import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  NODE_SETUP_PLANS_FILENAME,
  NODE_SETUP_POLICY_FILENAME,
  RuntimeDriverRegistry,
  generateNodeEd25519Keypair,
  readCliDispatchBlockReason,
  resolveRemoteNodeIdentityPath,
  writeCliProbeDiskCache,
  type DoctorReport,
  type FetchLike,
  type RuntimeCandidate,
  type RuntimeDriver,
  type RuntimeEvidence,
  type SetupApplyResult,
  type SetupPlan,
} from '../../node/src/index.ts';
import { isProcessAlive, shouldRequireSandboxedDelegate } from '../../platform/src/index.ts';
import { doctorOrder, vendorEnvRules } from '../../platform/src/provider-descriptors.ts';
import {
  BoundaryClient,
  ReadOnlyLocalStore,
  createModelProvider,
  resolveApiProviderConfigFromEnv,
  resolveModelProviderFromEnv,
  runTurnLoop,
  type PiAiRuntime,
} from '../../runner/src/index.ts';
import { buildLeafStackEnv, loadLeafUpConfig } from '../src/config.ts';
import {
  formatLeafDoctorHuman,
  formatLeafSetupHuman,
  inferApiProvider,
  runLeafDoctor,
  runLeafDoctorCli,
  runLeafSetup,
  runLeafSetupCli,
  type LeafDoctorReport,
  type LeafSetupResult,
} from '../src/doctor-setup.ts';
import { startLocalInlineStack } from '../src/local-inline.ts';
import {
  runLeafUninstall,
  writeLocalInlineRuntimeState,
} from '../src/local-lifecycle.ts';
import { runLeafNodeCli, type RunLeafNodeCliOptions } from '../src/node-cli.ts';
import {
  createUnifiedNodeRuntimeDriverRegistry,
  formatUnifiedNodeRuntimeIds,
  rewriteNodeCliCommands,
} from '../src/node-setup-sync.ts';
import { resolveHealthzProbeUrl, startLeafStack, waitForHealthz } from '../src/supervisor.ts';
import { installAuthenticatedCli, installSignedOutCli } from './helpers/authenticated-cli.ts';
import { cleanCtxTestEnv } from './helpers/clean-ctx-env.ts';
import { startCtxKernel } from './helpers/kernel.ts';
import { captureIo } from './helpers/stdio.ts';
import { createOfflineFetch, makeFakeExecutable, makeFakePiAiStub } from './helpers/stubs.ts';
import { createTempDirTracker } from './helpers/tmp.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN_LEAF_MJS = path.join(REPO_ROOT, 'packages/cli/bin', 'leaf.mjs');

async function captureFirstTurnApiWireProtocol(
  env: NodeJS.ProcessEnv,
  rawModel = 'test-model',
): Promise<{
  api: string;
  baseUrl?: string;
  apiKey?: string;
  modelId?: string;
  providerKind: string;
}> {
  const resolved = resolveApiProviderConfigFromEnv({ env });
  assert.ok(resolved, 'expected resolveApiProviderConfigFromEnv to resolve configured provider');

  let capturedApi = '';
  let capturedBaseUrl: string | undefined;
  let capturedApiKey: string | undefined;
  let capturedModelId: string | undefined;

  const fakeRuntime: PiAiRuntime = {
    normalizeContext: (ctx) => ctx,
    loadApi: async (apiName) => {
      capturedApi = apiName;
      return {
        stream: (model, _ctx, opts) => {
          capturedBaseUrl = typeof model.baseUrl === 'string' ? model.baseUrl : undefined;
          capturedApiKey = typeof opts?.apiKey === 'string' ? opts.apiKey : undefined;
          capturedModelId = typeof model.id === 'string' ? model.id : undefined;
          const resultMessage = {
            content: [{ type: 'text', text: 'ok' }],
            stopReason: 'stop',
            usage: { input: 1, output: 1 },
          };
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'text_delta' as const, delta: 'ok' };
            },
            result: async () => resultMessage,
          };
        },
      };
    },
  };

  assert.ok(resolved.config.kind !== 'mock');
  const provider = createModelProvider({
    ...resolved.config,
    piAiRuntime: fakeRuntime,
  });
  await provider.generate({
    system: '', tools: [],
    model: rawModel,
    messages: [{ role: 'user', content: 'hi' }],
  });

  return {
    api: capturedApi,
    baseUrl: capturedBaseUrl,
    apiKey: capturedApiKey,
    modelId: capturedModelId,
    providerKind: resolved.kind,
  };
}

function makeStubDriver(
  id: string,
  state: RuntimeEvidence['state'],
  opts: {
    label?: string;
    models?: string[];
    reasonCode?: string;
    nextAction?: string;
  } = {},
): RuntimeDriver {
  const label = opts.label ?? id;
  return {
    id,
    label,
    kind: id === 'ollama' || id === 'lmstudio' ? 'local_model' : 'cli',
    async discover(): Promise<RuntimeCandidate[]> {
      return state === 'not_found'
        ? []
        : [{ runtimeId: id, label, kind: id === 'ollama' || id === 'lmstudio' ? 'local_model' : 'cli', models: opts.models }];
    },
    async inspect(): Promise<RuntimeEvidence> {
      return {
        runtimeId: id,
        label,
        kind: id === 'ollama' || id === 'lmstudio' ? 'local_model' : 'cli',
        state,
        checkedAt: 1_700_000_000_000,
        inference: state === 'verified' ? 'succeeded' : 'untested',
        ...(opts.models ? { models: opts.models } : {}),
        ...(opts.reasonCode ? { reasonCode: opts.reasonCode } : {}),
        ...(opts.nextAction
          ? { nextAction: opts.nextAction }
          : state === 'unverified'
            ? { nextAction: `Run \`leaf doctor --verify-inference\` or send your first message to verify ${label}.` }
            : {}),
      };
    },
    async *execute() {
      yield {
        type: 'completed',
        text: 'ok',
        runtimeId: id,
        latencyMs: 1,
        timestamp: 1_700_000_000_001,
      };
    },
  };
}

function makeRegistry(drivers: readonly RuntimeDriver[]): RuntimeDriverRegistry {
  const registry = new RuntimeDriverRegistry();
  for (const d of drivers) registry.register(d);
  return registry;
}

function createFakeCliCredentials(homeDir: string, id: 'claude' | 'codex' | 'agy'): void {
  if (id === 'claude') {
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'test-token-claude' } }),
      { mode: 0o600 },
    );
    return;
  }
  if (id === 'codex') {
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'test-token-codex' } }),
      { mode: 0o600 },
    );
    return;
  }
  const agyDir = path.join(homeDir, '.config', 'antigravity');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'credentials.json'), JSON.stringify({ access_token: 'test-token-agy' }), {
    mode: 0o600,
  });
}

async function execNodeCli(
  argv: string[],
  opts: RunLeafNodeCliOptions,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const io = captureIo();
  const code = await runLeafNodeCli(argv, {
    ...opts,
    stdout: io.stdoutFn,
    stderr: io.stderrFn,
  });
  return { code, stdout: io.stdout, stderr: io.stderr };
}

describe('CLI setup, doctor, provider inference, node setup parity, and uninstall lifecycle contracts', () => {
  const tmp = createTempDirTracker('leaf-setup-doctor-');
  afterEach(() => tmp.cleanup());

  function makeNodeSetupFixture() {
    const root = tmp.makeDir('leaf-i4205-');
    const hostHome = path.join(root, 'host-home');
    const hostXdg = path.join(root, 'host-xdg');
    const hostConfigDir = path.join(root, 'host-config');
    const isolatedDir = path.join(root, 'isolated-data');
    const binDir = path.join(root, 'bin');
    for (const d of [hostHome, hostXdg, hostConfigDir, binDir]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: hostHome,
      USERPROFILE: hostHome,
      XDG_DATA_HOME: hostXdg,
      PATH: binDir,
      LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
    };
    return { root, hostHome, hostXdg, hostConfigDir, isolatedDir, binDir, baseEnv };
  }

  it('doctor skips unconfigured Feishu and diagnoses poll setup without blocking local readiness', async () => {
    const { root, hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const env = { ...baseEnv, LEAF_PI_AI_PATH: makeFakePiAiStub(root), ANTHROPIC_API_KEY: 'test-key' };
    const inspect = async (extra: NodeJS.ProcessEnv) => {
      const report = await runLeafDoctor({
        env: { ...env, ...extra }, homeDir: hostHome, dataDir: isolatedDir,
        skipLocalModels: true, fetchFn: createOfflineFetch(),
      });
      assert.equal(report.ready, true);
      const human = formatLeafDoctorHuman(report);
      assert.doesNotMatch(JSON.stringify(report) + human, /private-fixture/);
      const check = report.checks.find(c => c.id === 'feishu');
      if (check?.fix) assert.ok(human.includes(check.fix));
      return check;
    };
    assert.equal(await inspect({}), undefined);
    assert.equal(await inspect({ LEAF_FEISHU_APP_ID: ' ', LEAF_FEISHU_ALERT_WEBHOOK_URL: 'https://example.org/private-fixture' }), undefined);
    const poll = { LEAF_FEISHU_APP_ID: 'cli_test', LEAF_FEISHU_INBOUND_MODE: ' POLL ' };
    const partial = await inspect(poll);
    assert.equal(partial?.status, 'warn');
    assert.match(partial.fix!, /LEAF_FEISHU_APP_SECRET/);
    assert.match(partial.fix!, /LEAF_FEISHU_OWNER_OPEN_ID.*LEAF_FEISHU_OWNER_USER_ID/);
    assert.match(partial.fix!, /oc_\*.*LEAF_FEISHU_DEFAULT_CHAT_ID/);
    assert.doesNotMatch(partial.fix!, /VERIFICATION_TOKEN/);
    const complete = {
      ...poll, LEAF_FEISHU_APP_SECRET: 'private-fixture-secret',
      LEAF_FEISHU_OWNER_USER_ID: 'private-fixture-owner', LEAF_FEISHU_CHAT_ID: 'oc_private-fixture',
    };
    assert.equal((await inspect(complete))?.status, 'ok');
    const wrongChat = await inspect({ ...complete, LEAF_FEISHU_DEFAULT_CHAT_ID: 'ou_private-fixture' });
    assert.equal(wrongChat?.status, 'warn');
    assert.match(wrongChat.fix!, /轮询/);
    assert.doesNotMatch(wrongChat.fix!, /OWNER|APP_SECRET/);
  });

  it('doctor honors Lark aliases, webhook authentication and both modes without echoing inputs', async () => {
    const { hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const inspect = async (extra: NodeJS.ProcessEnv) => {
      const env = {
        ...baseEnv, LARKSUITE_CLI_APP_ID: 'cli_test', LARKSUITE_CLI_APP_SECRET: 'private-fixture-secret',
        LEAF_FEISHU_OWNER_OPEN_ID: 'ou_private-fixture', ...extra,
      };
      const report = await runLeafDoctor({
        env, homeDir: hostHome, dataDir: isolatedDir, skipLocalModels: true, fetchFn: createOfflineFetch(),
      });
      assert.doesNotMatch(JSON.stringify(report) + formatLeafDoctorHuman(report), /private-fixture/);
      return report.checks.find(c => c.id === 'feishu')!;
    };
    const missingAuth = await inspect({});
    assert.equal(missingAuth.status, 'warn');
    assert.match(missingAuth.fix!, /LEAF_FEISHU_VERIFICATION_TOKEN.*LEAF_FEISHU_ENCRYPT_KEY/);
    assert.doesNotMatch(missingAuth.fix!, /CHAT_ID/);
    assert.equal((await inspect({ LEAF_FEISHU_VERIFICATION_TOKEN: 'private-fixture-token' })).status, 'ok');
    const both = { LEAF_FEISHU_INBOUND_MODE: 'both', LEAF_FEISHU_ENCRYPT_KEY: 'private-fixture-key' };
    assert.match((await inspect(both)).fix!, /oc_\*/);
    assert.equal((await inspect({ ...both, LEAF_FEISHU_DEFAULT_CHAT_ID: 'oc_test' })).status, 'ok');
    assert.match((await inspect({ LARKSUITE_CLI_APP_ID: ' ' })).fix!, /LEAF_FEISHU_APP_ID/);
    assert.match((await inspect({ LEAF_FEISHU_INBOUND_MODE: 'private-fixture-mode' })).fix!, /LEAF_FEISHU_INBOUND_MODE/);
    for (const mode of ['ws', ' WebSocket ']) {
      const ws = { LEAF_FEISHU_INBOUND_MODE: mode };
      const unpaired = await inspect({ ...ws, LEAF_FEISHU_OWNER_OPEN_ID: '' });
      assert.equal(unpaired.status, 'ok');
      assert.match(unpaired.detail, /ws.*私聊.*配对码/);
      assert.doesNotMatch((await inspect(ws)).detail, /配对/);
      assert.match((await inspect({ ...ws, LARKSUITE_CLI_APP_SECRET: '' })).fix!, /APP_SECRET/);
    }
  });

  it('doctor and auto setup reject a stopped Ollama after successful local-only setup', async () => {
    const { root, hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const origin = 'http://127.0.0.1:41834';
    const env = { ...baseEnv, OLLAMA_HOST: origin, LEAF_PI_AI_PATH: makeFakePiAiStub(root) };
    const workspaceDir = path.join(root, 'ollama-proj');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const args = ['--json', '--data-dir', isolatedDir, '--home', hostHome];
    const online = createOfflineFetch({
      [`${origin}/api/tags`]: { status: 200, body: { models: [{ name: 'llama3.2' }] } },
    });
    const setup = async (fetchFn: FetchLike, expectedCode: number) => {
      const io = captureIo();
      const code = await runLeafSetupCli(['--runtime', 'auto', '--workspace', workspaceDir, ...args], {
        env, fetchFn, stdout: io.stdoutFn, stderr: io.stderrFn,
      });
      assert.equal(code, expectedCode, io.stderr);
      return JSON.parse(io.stdout) as LeafSetupResult;
    };
    const initial = await setup(online, 0);
    assert.equal(initial.baseUrl, `${origin}/v1`);
    assert.equal(initial.doctor.runtimes.configured.onboardingCompleted, true);
    assert.match(initial.doctor.checks.find((c) => c.id === 'execution_backend')!.detail, /1 local model server\(s\), 0 API/);

    const settingsPath = path.join(isolatedDir, 'settings.json');
    const settings = () => JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    const offline = createOfflineFetch();
    const io = captureIo();
    const code = await runLeafDoctorCli(args, { env, fetchFn: offline, stdout: io.stdoutFn, stderr: io.stderrFn });
    assert.equal(code, 1, io.stderr);
    const report = JSON.parse(io.stdout) as LeafDoctorReport;
    assert.equal(report.ready, false);
    const backend = report.checks.find((c) => c.id === 'execution_backend');
    assert.equal(backend?.status, 'fail');
    assert.match(backend.detail, /Ollama.*unreachable/i);
    assert.ok(backend.detail.includes(origin));
    assert.match(report.fixes.join(' '), /start Ollama/i);
    assert.equal(settings().onboardingCompleted, true, 'doctor stays read-only');

    const retry = await setup(offline, 1);
    assert.equal(retry.ok, false);
    assert.equal(retry.doctor.ready, false);
    // Preserve prior onboardingCompleted: true on an already-onboarded workspace even when retry readiness fails.
    assert.equal(retry.doctor.runtimes.configured.onboardingCompleted, true);
    assert.equal(settings().onboardingCompleted, true);
    assert.equal((await setup(online, 0)).ok, true);
    assert.equal(settings().onboardingCompleted, true);
  });

  it('checks the saved Ollama port even when discovery changes and another backend is ready', async () => {
    const { root, hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const env = { ...baseEnv, LEAF_PI_AI_PATH: makeFakePiAiStub(root) };
    const opts = { homeDir: hostHome, dataDir: isolatedDir, env };
    const origin = 'http://127.0.0.1:41835';
    const tags = { status: 200, body: { models: [{ name: 'llama3.2' }] } };
    const setup = await runLeafSetup({
      ...opts, runtime: 'auto', env: { ...env, OLLAMA_HOST: origin },
      fetchFn: createOfflineFetch({ [`${origin}/api/tags`]: tags }),
    });
    assert.equal(setup.ok, true);
    const differentServer = createOfflineFetch({
      'http://127.0.0.1:11434/api/tags': tags,
      'http://127.0.0.1:1234/v1/models': { status: 200, body: { data: [{ id: 'other' }] } },
    });
    const report = await runLeafDoctor({
      ...opts, env: { ...env, ANTHROPIC_API_KEY: 'test-key' }, fetchFn: differentServer,
    });
    assert.equal(report.ready, false);
    assert.equal(report.runtimes.localModels.find((m) => m.provider === 'ollama')?.baseUrl, origin);
    assert.match(formatLeafDoctorHuman(report), /Ollama.*unreachable/i);
    const empty = await runLeafDoctor({
      ...opts, fetchFn: createOfflineFetch({ [`${origin}/api/tags`]: { status: 200, body: { models: [] } } }),
    });
    assert.equal(empty.ready, false);
    assert.match(empty.fixes.join(' '), /ollama pull/);
    const skipped = await runLeafDoctor({ ...opts, skipLocalModels: true, fetchFn: createOfflineFetch() });
    assert.equal(skipped.ready, true);
    assert.ok(skipped.runtimes.localModels.every((m) => m.error === 'skipped'));
  });

  it('a saved Ollama placeholder alone cannot satisfy readiness before runtime selection', async () => {
    const { root, hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const env = { ...baseEnv, LEAF_PI_AI_PATH: makeFakePiAiStub(root) };
    fs.mkdirSync(isolatedDir, { mode: 0o700 });
    fs.writeFileSync(path.join(isolatedDir, 'provider-keys.json'), JSON.stringify({
      version: 1,
      providers: { ollama: { baseUrl: 'http://localhost:11434/v1', model: 'llama3.2', apiKey: 'ollama' } },
    }), { mode: 0o600 });
    const requests: string[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      if (String(url).endsWith('/api/tags')) requests.push(`${url} ${init?.redirect}`);
      throw new Error('ECONNREFUSED');
    };
    const opts = { homeDir: hostHome, dataDir: isolatedDir, env, fetchFn };
    const report = await runLeafDoctor(opts);
    assert.deepEqual(requests, ['http://localhost:11434/api/tags manual']);
    assert.equal(report.runtimes.configured.rootRuntime, null);
    assert.equal(report.ready, false);
    assert.match(formatLeafDoctorHuman(report), /Ollama.*unreachable/i);
    const withAlternative = await runLeafDoctor({ ...opts, env: { ...env, ANTHROPIC_API_KEY: 'test-key' } });
    assert.equal(withAlternative.ready, true);
    assert.match(withAlternative.checks.find((c) => c.id === 'execution_backend')!.detail, /1 API provider/);
  });

  it('leaf doctor reports ECONNREFUSED/connect failed instead of bare TypeError when local model servers are not running', async () => {
    const { root, hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const closedPort = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close((err) => (err ? reject(err) : resolve(port)));
      });
    });
    const closedOrigin = `http://127.0.0.1:${closedPort}`;
    const env = {
      ...baseEnv,
      HOME: hostHome,
      LEAF_DATA_DIR: isolatedDir,
      LEAF_PI_AI_PATH: makeFakePiAiStub(root),
      OLLAMA_HOST: closedOrigin,
      LMSTUDIO_HOST: closedOrigin,
    };
    const report = await runLeafDoctor({
      homeDir: hostHome,
      dataDir: isolatedDir,
      env,
      gatewayUrl: closedOrigin,
    });
    assert.equal(report.runtimes.localModels.length, 2);
    for (const lm of report.runtimes.localModels) {
      assert.equal(lm.reachable, false);
      assert.equal(lm.error, 'ECONNREFUSED');
      assert.notEqual(lm.error, 'TypeError');
    }

    // Configured Ollama server unreachable surfaces the sanitized error code in human output too
    fs.mkdirSync(isolatedDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(isolatedDir, 'provider-keys.json'),
      JSON.stringify({
        version: 1,
        providers: { ollama: { baseUrl: `${closedOrigin}/v1`, model: 'llama3.2', apiKey: 'ollama' } },
      }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(isolatedDir, 'settings.json'),
      JSON.stringify({ rootRuntime: 'api', activeProviderKind: 'custom', defaultModel: 'api:custom/llama3.2' }),
      { mode: 0o600 },
    );
    const boundReport = await runLeafDoctor({
      homeDir: hostHome,
      dataDir: isolatedDir,
      env,
      gatewayUrl: closedOrigin,
    });
    assert.match(formatLeafDoctorHuman(boundReport), /Ollama.*unreachable \(ECONNREFUSED\)/);

    // Bare TypeError without cause degrades cleanly to 'connect failed' without leaking TypeError
    const bareReport = await runLeafDoctor({
      homeDir: hostHome,
      dataDir: isolatedDir,
      env,
      fetchFn: async () => {
        throw new TypeError('fetch failed');
      },
    });
    assert.ok(bareReport.runtimes.localModels.every((m) => m.error === 'connect failed'));
  });

  it('distinguishes LM Studio from unrelated keyless loopback APIs', async () => {
    const { root, hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const env = { ...baseEnv, LEAF_PI_AI_PATH: makeFakePiAiStub(root) };
    const opts = { homeDir: hostHome, dataDir: isolatedDir, env };
    const setup = await runLeafSetup({
      ...opts, runtime: 'auto',
      fetchFn: createOfflineFetch({
        'http://127.0.0.1:1234/v1/models': { status: 200, body: { data: [{ id: 'test-model' }] } },
      }),
    });
    assert.equal(setup.ok, true);
    const offline = await runLeafDoctor({ ...opts, fetchFn: createOfflineFetch() });
    assert.equal(offline.ready, false);
    assert.match(formatLeafDoctorHuman(offline), /LM Studio.*unreachable/i);
    const generic = await runLeafSetup({
      ...opts, runtime: 'api', provider: 'custom', apiMode: 'chat', model: 'test-model',
      baseUrl: 'http://127.0.0.1:8080/v1',
      fetchFn: createOfflineFetch({
        'http://127.0.0.1:8080/v1/models': { status: 404, body: {} },
      }),
    });
    assert.equal(generic.ok, true);
    const genericOffline = await runLeafDoctor({ ...opts, fetchFn: createOfflineFetch() });
    assert.equal(genericOffline.ready, false);
    const execDetail = genericOffline.checks.find((c) => c.id === 'execution_backend')?.detail ?? '';
    assert.doesNotMatch(execDetail, /LM Studio|Ollama/i);
    assert.match(execDetail, /local API endpoint.*127\.0\.0\.1:8080\/v1.*unreachable/i);
  });

  it('leaf setup enforces unified --api-key-env allowlist upfront, infers provider from --api-key-stdin prefixes, and rejects offline loopback endpoints', async () => {
    const { root, hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const fakePiAi = makeFakePiAiStub(root);
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      LEAF_PI_AI_PATH: fakePiAi,
      MY_TOKEN: 'sk-disallowed-token-secret-9999',
      CUSTOM_KEY: 'sk-custom-allowed-key-1111',
      API_KEY: 'sk-generic-allowed-key-2222',
      OPENAI_API_KEY: 'sk-official-openai-3333',
    };

    // 1. Disallowed --api-key-env (MY_TOKEN, AWS_SECRET_ACCESS_KEY, cross-origin OPENAI_API_KEY) fails BEFORE writing any file
    const badEnvDir = path.join(isolatedDir, 'bad-env');
    for (const [args, pattern] of [
      [
        ['--runtime', 'api', '--provider', 'openai', '--model', 'gpt-5', '--api-key-env', 'MY_TOKEN'],
        /\*_API_KEY|\*_KEY/,
      ],
      [
        ['--runtime', 'api', '--provider', 'custom', '--base-url', 'https://relay.example.com/v1', '--model', 'm', '--api-key-env', 'AWS_SECRET_ACCESS_KEY'],
        /restricted|\*_API_KEY|\*_KEY/,
      ],
      [
        ['--runtime', 'api', '--provider', 'custom', '--base-url', 'https://relay.example.com/v1', '--model', 'm', '--api-key-env', 'OPENAI_API_KEY'],
        /official origin|\*_API_KEY|\*_KEY/,
      ],
    ] as const) {
      const io = captureIo();
      const code = await runLeafSetupCli([...args, '--data-dir', badEnvDir, '--home', hostHome, '--skip-local-models'], {
        env,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
        stdout: io.stdoutFn,
        stderr: io.stderrFn,
      });
      assert.equal(code, 2, `expected exit 2 for ${args.join(' ')}, got stdout=${io.stdout} stderr=${io.stderr}`);
      assert.match(io.stderr, pattern);
      assert.equal(io.stderr.includes('sk-disallowed-token-secret-9999'), false);
      assert.equal(fs.existsSync(path.join(badEnvDir, 'provider-keys.json')), false, 'must not write provider-keys.json on rejected --api-key-env');
      assert.equal(fs.existsSync(path.join(badEnvDir, 'settings.json')), false, 'must not write settings.json on rejected --api-key-env');
    }

    // 1b. Documented CUSTOM_KEY and API_KEY succeed in setup, doctor, and runner
    for (const envVar of ['CUSTOM_KEY', 'API_KEY'] as const) {
      const okDir = path.join(isolatedDir, `ok-${envVar.toLowerCase()}`);
      const res = await runLeafSetup({
        runtime: 'api',
        provider: 'custom',
        baseUrl: 'https://relay.example.com/v1',
        model: 'relay-model',
        apiKeyEnv: envVar,
        dataDir: okDir,
        homeDir: hostHome,
        skipLocalModels: true,
        env,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(res.ok, true);
      assert.equal(res.doctor.ready, true);
      const turn = await captureFirstTurnApiWireProtocol(
        { ...env, LEAF_DATA_DIR: okDir },
        'api:custom/relay-model',
      );
      assert.equal(turn.providerKind, 'custom');
      assert.equal(turn.baseUrl, 'https://relay.example.com/v1');
      assert.equal(turn.apiKey, env[envVar]);
    }

    // 1c. Pre-existing manually edited disallowed apiKeyEnv in provider-keys.json surfaces an explicit diagnostic in doctor
    const manualBadDir = path.join(isolatedDir, 'manual-bad-env');
    fs.mkdirSync(manualBadDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(manualBadDir, 'provider-keys.json'),
      JSON.stringify({ version: 1, providers: { custom: { baseUrl: 'https://relay.example.com/v1', model: 'm', slots: [{ id: 'default', apiKeyEnv: 'MY_TOKEN' }] } } }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(manualBadDir, 'settings.json'),
      JSON.stringify({ onboardingCompleted: false, rootRuntime: 'api', providerKind: 'custom', 'model.root': 'm' }),
      { mode: 0o600 },
    );
    const manualDoc = await runLeafDoctor({
      dataDir: manualBadDir,
      homeDir: hostHome,
      skipLocalModels: true,
      env: { ...baseEnv, LEAF_PI_AI_PATH: fakePiAi, MY_TOKEN: 'sk-disallowed-token-secret-9999' },
      nodeVersion: '24.15.0',
      fetchFn: createOfflineFetch(),
    });
    assert.equal(manualDoc.ready, false);
    assert.match(formatLeafDoctorHuman(manualDoc), /Disallowed apiKeyEnv.*MY_TOKEN/i);

    // 2. Omitting --provider with --api-key-stdin infers gemini (AIza...), anthropic (sk-ant-...), openai (sk-...), and rejects unrecognized prefixes
    for (const [label, secret, expectedProvider, expectedModel] of [
      ['gemini', 'AI' + 'zaSyTestGeminiKey1234567890', 'gemini', 'api:gemini/gemini-3.8-flash'],
      ['anthropic', 'sk-ant-' + 'api03-testAnthropicKey123456', 'anthropic', 'api:anthropic/claude-sonnet-5-6'],
      ['openai', 'sk-proj-' + 'testOpenAiKey1234567890', 'openai', 'api:openai/gpt-6.2-sol'],
    ] as const) {
      const keyDir = path.join(isolatedDir, `infer-${label}`);
      const io = captureIo();
      const code = await runLeafSetupCli(
        ['--runtime', 'api', '--api-key-stdin', '--data-dir', keyDir, '--home', hostHome, '--skip-local-models', '--json'],
        {
          env: { ...baseEnv, LEAF_PI_AI_PATH: fakePiAi },
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          readStdin: async () => `${secret}\n`,
          stdout: io.stdoutFn,
          stderr: io.stderrFn,
        },
      );
      assert.equal(code, 0, io.stderr || io.stdout);
      assert.equal(io.stdout.includes(secret), false);
      const parsed = JSON.parse(io.stdout) as LeafSetupResult;
      assert.equal(parsed.ok, true);
      assert.equal(parsed.provider, expectedProvider);
      assert.equal(parsed.model, expectedModel);
    }

    for (const ambiguousKey of ['gsk_' + 'testGroqSecretKey123456', 'sk-or-v1-' + 'openrouterSecret123456', 'opaque-vendor-token-987654']) {
      const ambDir = path.join(isolatedDir, 'infer-ambiguous');
      const io = captureIo();
      const code = await runLeafSetupCli(
        ['--runtime', 'api', '--api-key-stdin', '--data-dir', ambDir, '--home', hostHome, '--skip-local-models'],
        {
          env: { ...baseEnv, LEAF_PI_AI_PATH: fakePiAi },
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          readStdin: async () => `${ambiguousKey}\n`,
          stdout: io.stdoutFn,
          stderr: io.stderrFn,
        },
      );
      assert.equal(code, 2);
      assert.match(io.stderr, /--provider/);
      assert.equal(io.stderr.includes(ambiguousKey), false, 'must never leak rejected stdin key');
      assert.equal(fs.existsSync(path.join(ambDir, 'provider-keys.json')), false);
    }

    // 3. Offline loopback Ollama (:11434) or custom loopback (:18080) with --api-key-stdin reports ok:false / ready:false (exit 1) on ECONNREFUSED
    for (const [name, loopbackUrl] of [
      ['offline-ollama-keyed', 'http://127.0.0.1:11434/v1'],
      ['offline-custom-keyed', 'http://127.0.0.1:18080/v1'],
    ] as const) {
      const offDir = path.join(isolatedDir, name);
      const io = captureIo();
      const code = await runLeafSetupCli(
        [
          '--runtime', 'api',
          '--provider', 'custom',
          '--base-url', loopbackUrl,
          '--model', 'qwen3:8b',
          '--api-key-stdin',
          '--data-dir', offDir,
          '--home', hostHome,
          '--json',
        ],
        {
          env: { ...baseEnv, LEAF_PI_AI_PATH: fakePiAi },
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          readStdin: async () => 'sk-local-dummy-123456\n',
          stdout: io.stdoutFn,
          stderr: io.stderrFn,
        },
      );
      assert.equal(code, 1, `expected exit 1 for offline ${loopbackUrl}`);
      const res = JSON.parse(io.stdout) as LeafSetupResult;
      assert.equal(res.ok, false);
      assert.equal(res.configured, false);
      assert.deepEqual(res.filesWritten, []);
      assert.equal(res.doctor.ready, false);
      assert.match(res.doctor.checks.find((c) => c.id === 'execution_backend')?.detail ?? '', /unreachable/i);
      assert.equal(fs.existsSync(path.join(offDir, 'settings.json')), false);
      assert.equal(fs.existsSync(path.join(offDir, 'policy.json')), false);
      assert.equal(fs.existsSync(path.join(offDir, 'provider-keys.json')), false);
    }
  });


  for (const source of ['stdin', 'env'] as const) {
    it(`auto setup preserves a saved custom API (${source}) when local models appear`, async () => {
      const { root, isolatedDir, baseEnv } = makeNodeSetupFixture();
      const env: NodeJS.ProcessEnv = { ...baseEnv, LEAF_PI_AI_PATH: makeFakePiAiStub(root) };
      const key = 'sk-remote-custom-test-1234';
      const baseUrl = 'https://example.org';
      if (source === 'env') env.DEMO_KEY = key;
      const setup = async (args: string[], fetchFn: FetchLike, expectedCode = 0) => {
        const io = captureIo();
        const code = await runLeafSetupCli([...args, '--data-dir', isolatedDir, '--json'], {
          env, fetchFn, readStdin: async () => key, stdout: io.stdoutFn, stderr: io.stderrFn,
        });
        assert.equal(code, expectedCode, io.stderr || io.stdout);
        assert.ok(!io.stdout.includes(key));
        return JSON.parse(io.stdout) as LeafSetupResult;
      };
      await setup([
        '--runtime', 'api', '--provider', 'custom', '--base-url', baseUrl,
        '--api-mode', 'anthropic', '--model', 'demo-chat',
        ...(source === 'stdin' ? ['--api-key-stdin'] : ['--api-key-env', 'DEMO_KEY']),
      ], createOfflineFetch());
      const read = (name: string) => fs.readFileSync(path.join(isolatedDir, name), 'utf8');
      const savedKeys = read('provider-keys.json');
      const ollama = createOfflineFetch({
        'http://127.0.0.1:11434/api/tags': { status: 200, body: { models: [{ name: 'llama3.2' }] } },
      });
      const lmStudio = createOfflineFetch({
        'http://127.0.0.1:1234/v1/models': { status: 200, body: { data: [{ id: 'qwen' }] } },
      });
      const auto = ['--runtime', 'auto'];
      for (const fetchFn of [ollama, lmStudio, createOfflineFetch()]) {
        const result = await setup(auto, fetchFn);
        assert.equal(result.baseUrl, baseUrl);
        assert.equal(result.model, 'api:custom/demo-chat');
        assert.equal(read('provider-keys.json'), savedKeys);
        const settings = JSON.parse(read('settings.json'));
        assert.equal(settings.providerBaseUrl, baseUrl);
        assert.equal(settings['model.root'], 'demo-chat');
        const policy = JSON.parse(read('policy.json'));
        assert.equal(policy.defaultModel, result.model);
        assert.equal(policy.roleModels.worker.model, result.model);
      }
      const turn = await captureFirstTurnApiWireProtocol({ ...env, LEAF_DATA_DIR: isolatedDir });
      assert.equal(turn.api, 'anthropic-messages');
      assert.equal(turn.baseUrl, baseUrl);
      assert.equal(turn.apiKey, key);

      if (source === 'env') {
        delete env.DEMO_KEY;
        const missingKey = await setup(auto, ollama, 1);
        assert.equal(missingKey.configured, false);
        assert.match(missingKey.warnings.join(' '), /existing custom API/);
        assert.equal(read('provider-keys.json'), savedKeys);
      }
    });
  }

  it('clears stale anthropic apiMode when explicitly switching custom to LM Studio', async () => {
    const { root, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const env = { ...baseEnv, LEAF_PI_AI_PATH: makeFakePiAiStub(root) };
    const opts = {
      runtime: 'api', provider: 'custom', dataDir: isolatedDir, env, fetchFn: createOfflineFetch(),
    } as const;
    const remote = await runLeafSetup({
      ...opts, apiMode: 'anthropic', baseUrl: 'https://example.org',
      model: 'claude-3-7-sonnet', apiKeyFromStdin: 'sk-remote-anthropic-custom-1234',
    });
    assert.equal(remote.ok, true);
    const local = await runLeafSetup({
      ...opts, baseUrl: 'http://127.0.0.1:1234/v1', model: 'qwen2.5-coder-7b',
      fetchFn: createOfflineFetch({
        'http://127.0.0.1:1234/v1/models': { status: 200, body: { data: [{ id: 'qwen2.5-coder-7b' }] } },
      }),
    });
    assert.equal(local.ok, true);
    const turn = await captureFirstTurnApiWireProtocol({ ...env, LEAF_DATA_DIR: isolatedDir });
    assert.equal(turn.providerKind, 'custom');
    assert.equal(turn.api, 'openai-completions');
    assert.equal(turn.baseUrl, 'http://127.0.0.1:1234/v1');
    assert.notEqual(turn.apiKey, 'sk-remote-anthropic-custom-1234');

    // The same endpoint can list another model first on a later scan.
    const auto = await runLeafSetup({
      runtime: 'auto', dataDir: isolatedDir, env,
      fetchFn: createOfflineFetch({
        'http://127.0.0.1:1234/v1/models': {
          status: 200, body: { data: [{ id: 'another-model' }, { id: 'qwen2.5-coder-7b' }] },
        },
      }),
    });
    assert.equal(auto.model, 'api:custom/qwen2.5-coder-7b');
    const nodePolicy = JSON.parse(fs.readFileSync(path.join(isolatedDir, NODE_SETUP_POLICY_FILENAME), 'utf8'));
    assert.equal(nodePolicy.defaultModel, 'qwen2.5-coder-7b');
  });

  it('drops stale responses/anthropic apiMode across different baseUrls (including same-origin path change) and preserves explicit apiMode on same-endpoint updates', async () => {
    const dir = tmp.makeDir('leaf-i3863-same-vs-diff-endpoint-');
    const homeDir = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    const emptyBin = path.join(dir, 'empty-bin');
    const fakePiAi = makeFakePiAiStub(dir);
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(emptyBin, { recursive: true });

    const baseEnv: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PATH: emptyBin,
      LEAF_PI_AI_PATH: fakePiAi,
      LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
    };

    const runCustom = (overrides: Parameters<typeof runLeafSetup>[0]) =>
      runLeafSetup({
        runtime: 'api',
        provider: 'custom',
        dataDir,
        homeDir,
        skipLocalModels: true,
        env: baseEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
        ...overrides,
      });

    assert.equal((await runCustom({
      apiMode: 'responses',
      baseUrl: 'https://relay.example.test/responses',
      model: 'gpt-4.1',
      apiKeyFromStdin: 'sk-relay-key-11111111',
    })).ok, true);

    assert.equal((await runCustom({
      baseUrl: 'https://relay.example.test/responses/',
      apiKeyFromStdin: 'sk-relay-key-22222222',
    })).ok, true);
    let keysDoc = JSON.parse(fs.readFileSync(path.join(dataDir, 'provider-keys.json'), 'utf8')) as {
      providers: { custom: { apiMode?: string } };
    };
    assert.equal(keysDoc.providers.custom.apiMode, 'responses');
    assert.equal((await captureFirstTurnApiWireProtocol({ ...baseEnv, LEAF_DATA_DIR: dataDir })).api, 'openai-responses');

    assert.equal((await runCustom({ apiKeyFromStdin: 'sk-relay-key-33333333' })).ok, true);
    keysDoc = JSON.parse(fs.readFileSync(path.join(dataDir, 'provider-keys.json'), 'utf8'));
    assert.equal(keysDoc.providers.custom.apiMode, 'responses');

    assert.equal((await runCustom({
      baseUrl: 'https://relay.example.test/v1',
      model: 'qwen-chat',
      apiKeyFromStdin: 'sk-relay-key-44444444',
    })).ok, true);
    keysDoc = JSON.parse(fs.readFileSync(path.join(dataDir, 'provider-keys.json'), 'utf8'));
    assert.equal(keysDoc.providers.custom.apiMode, undefined);
    assert.equal((await captureFirstTurnApiWireProtocol({ ...baseEnv, LEAF_DATA_DIR: dataDir })).api, 'openai-completions');

    await runCustom({
      apiMode: 'anthropic',
      baseUrl: 'https://other.example.test/anthropic',
      model: 'claude-sonnet',
      apiKeyFromStdin: 'sk-other-55555555',
    });
    assert.equal((await runCustom({
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'local-llama',
    })).ok, true);
    keysDoc = JSON.parse(fs.readFileSync(path.join(dataDir, 'provider-keys.json'), 'utf8'));
    assert.equal(keysDoc.providers.custom.apiMode, undefined);
    assert.equal((await captureFirstTurnApiWireProtocol({ ...baseEnv, LEAF_DATA_DIR: dataDir })).api, 'openai-completions');
  });

  // ── Gemini native URL inference vs /openai compat & explicit --provider ──

  it('inferApiProvider maps native generativelanguage.googleapis.com URLs to gemini, /openai compat URLs to custom, and always honors explicit provider', () => {
    assert.equal(inferApiProvider({ baseUrl: 'https://generativelanguage.googleapis.com', apiKeyEnv: 'GEMINI_API_KEY', model: 'gemini-2.5-flash' }), 'gemini');
    assert.equal(inferApiProvider({ baseUrl: 'https://generativelanguage.googleapis.com/' }), 'gemini');
    assert.equal(inferApiProvider({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }), 'gemini');
    assert.equal(inferApiProvider({ baseUrl: 'https://generativelanguage.googleapis.com/v1' }), 'gemini');
    assert.equal(inferApiProvider({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKeyEnv: 'GEMINI_API_KEY', model: 'gemini-2.5-flash' }), 'custom');
    assert.equal(inferApiProvider({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/' }), 'custom');
    assert.equal(inferApiProvider({ baseUrl: 'https://generativelanguage.googleapis.com/v1/openai' }), 'custom');
    assert.equal(inferApiProvider({ explicit: 'custom', baseUrl: 'https://generativelanguage.googleapis.com', apiKeyEnv: 'GEMINI_API_KEY', model: 'gemini-2.5-flash' }), 'custom');
    assert.equal(inferApiProvider({ explicit: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' }), 'openai');
    assert.equal(inferApiProvider({ explicit: 'gemini', baseUrl: 'https://proxy.example.test/gemini' }), 'gemini');
  });

  it('end-to-end leaf setup CLI selects google-generative-ai for native Gemini URL, openai-completions for /v1beta/openai, and respects explicit --provider', async () => {
    const dir = tmp.makeDir('leaf-i3864-gemini-cli-');
    const homeDir = path.join(dir, 'home');
    const emptyBin = path.join(dir, 'empty-bin');
    const fakePiAi = makeFakePiAiStub(dir);
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(emptyBin, { recursive: true });

    const env: NodeJS.ProcessEnv = {
      HOME: homeDir,
      PATH: emptyBin,
      LEAF_PI_AI_PATH: fakePiAi,
      GEMINI_API_KEY: 'AI' + 'za-test-gemini-native-1234',
      OPENAI_API_KEY: 'sk-ambient-openai-should-not-hijack-9999',
    };

    const runSetupJson = async (extraArgs: string[], dataDir: string) => {
      const io = captureIo();
      const code = await runLeafSetupCli(
        [
          '--runtime', 'api',
          ...extraArgs,
          '--api-key-env', 'GEMINI_API_KEY',
          '--model', 'gemini-2.5-flash',
          '--data-dir', dataDir,
          '--home', homeDir,
          '--skip-local-models',
          '--json',
        ],
        {
          env,
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          stdout: io.stdoutFn,
          stderr: io.stderrFn,
        },
      );
      assert.equal(code, 0, io.stdout);
      return JSON.parse(io.stdout) as LeafSetupResult;
    };

    const nativeDir = path.join(dir, 'data-native');
    const nativeRes = await runSetupJson(['--base-url', 'https://generativelanguage.googleapis.com'], nativeDir);
    assert.equal(nativeRes.ok, true);
    assert.equal(nativeRes.provider, 'gemini');
    assert.equal(nativeRes.baseUrl, 'https://generativelanguage.googleapis.com');
    assert.equal(nativeRes.model, 'api:gemini/gemini-2.5-flash');

    const nativeTurn = await captureFirstTurnApiWireProtocol({ ...env, LEAF_DATA_DIR: nativeDir });
    assert.equal(nativeTurn.providerKind, 'gemini');
    assert.equal(nativeTurn.api, 'google-generative-ai');
    assert.equal(nativeTurn.baseUrl, 'https://generativelanguage.googleapis.com');
    assert.equal(nativeTurn.apiKey, 'AI' + 'za-test-gemini-native-1234');

    const compatDir = path.join(dir, 'data-compat');
    const compatRes = await runSetupJson(['--base-url', 'https://generativelanguage.googleapis.com/v1beta/openai'], compatDir);
    assert.equal(compatRes.ok, true);
    assert.equal(compatRes.provider, 'custom');
    assert.equal(compatRes.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');

    const compatTurn = await captureFirstTurnApiWireProtocol({ ...env, LEAF_DATA_DIR: compatDir });
    assert.equal(compatTurn.providerKind, 'custom');
    assert.equal(compatTurn.api, 'openai-completions');
    assert.equal(compatTurn.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai');
    assert.equal(compatTurn.apiKey, 'AI' + 'za-test-gemini-native-1234');

    const explicitDir = path.join(dir, 'data-explicit');
    const explicitRes = await runSetupJson(['--provider', 'custom', '--base-url', 'https://generativelanguage.googleapis.com'], explicitDir);
    assert.equal(explicitRes.ok, true);
    assert.equal(explicitRes.provider, 'custom');
  });

  // ── leaf node setup / doctor parity & --data-dir isolation ──

  it('round-trips all seven local CLI settings through the node policy and read-only fallback', async () => {
    const { root, hostHome, binDir, baseEnv } = makeNodeSetupFixture();
    const authProbeOutputs: Record<string, string> = {
      claude: '{"loggedIn":true}',
      codex: 'Logged in using ChatGPT',
      agy: 'gemini-2.5-pro\tGemini 2.5 Pro',
      opencode: '1 credentials',
      devin: 'Logged in',
      kimi: '{"providers":{"managed:kimi-code":{"type":"kimi","oauth":{"access_token":"ok"}}}}',
      pi: '{"authenticated":true}',
    };
    for (const [runtime, mode, primary] of [
      ['claude', 'claude-cli', 'cli-claude-code'], ['codex', 'codex-cli', 'cli-codex'],
      ['agy', 'agy-cli', 'cli-antigravity'], ['opencode', 'opencode', 'cli-opencode'],
      ['devin', 'devin', 'cli-devin'], ['kimi', 'kimi', 'cli-kimi'], ['pi', 'pi', 'cli-pi'],
    ] as const) {
      const authOut = authProbeOutputs[runtime]!;
      makeFakeExecutable(
        binDir,
        runtime,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${runtime} 1.0.0"; exit 0; fi\nprintf '%s\\n' '${authOut}'\n`,
      );
      const dataDir = path.join(root, runtime);
      const opts = {
        env: baseEnv, homeDir: hostHome, setupDrivers: makeRegistry([makeStubDriver(runtime, 'unverified')]),
        localNodeState: 'running' as const,
      };
      const setup = await runLeafSetup({
        runtime, model: 'model-a', dataDir, env: baseEnv, homeDir: hostHome,
        skipLocalModels: true, fetchFn: createOfflineFetch(),
      });
      assert.equal(setup.ok, true, runtime);
      assert.equal(setup.configured, true, runtime);
      const nodePath = path.join(dataDir, NODE_SETUP_POLICY_FILENAME);
      assert.ok(setup.filesWritten.includes(nodePath), runtime);
      assert.equal(JSON.parse(fs.readFileSync(nodePath, 'utf8')).defaultRuntimeId, runtime);
      fs.unlinkSync(nodePath);
      const doctor = await execNodeCli(['doctor', '--data-dir', dataDir, '--json'], opts);
      assert.equal(doctor.code, 0, doctor.stdout);
      assert.equal(JSON.parse(doctor.stdout).defaultRuntime, runtime);
      assert.equal(fs.existsSync(nodePath), false);

      const settingsPath = path.join(dataDir, 'settings.json');
      const imports = { primaryCodingCliId: 'cli-codex', codingCliIds: ['cli-codex', 'cli-pi'], mcpServerIds: ['saved'] };
      fs.writeFileSync(settingsPath, JSON.stringify({ 'desktop.imports': imports, onboardingCompleted: false }));
      const apply = await execNodeCli([
        'setup', '--apply', '--runtime', runtime, '--model', 'model-b', '--data-dir', dataDir, '--json',
      ], opts);
      assert.equal(apply.code, 0, apply.stdout + apply.stderr);
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.equal(settings.rootRuntime, mode);
      assert.equal(settings.projectRuntime, mode);
      assert.equal(settings.onboardingCompleted, true);
      assert.equal(settings['desktop.imports'].primaryCodingCliId, primary);
      assert.deepEqual(settings['desktop.imports'].codingCliIds, [...new Set([...imports.codingCliIds, primary])]);
      assert.deepEqual(settings['desktop.imports'].mcpServerIds, ['saved']);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, 'policy.json'), 'utf8')).defaultModel, `${mode}/model-b`);
    }
  });

  it('node scan isolates previews and writes under --data-dir, with --config taking precedence', async () => {
    const { hostHome, hostConfigDir, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const hostConfig = path.join(hostConfigDir, 'override.json');
    const opts = {
      homeDir: hostHome,
      env: { ...baseEnv, LEAF_DATA_DIR: hostConfigDir, LEAF_NODE_CAPABILITIES_PATH: hostConfig },
    };
    const scan = (...args: string[]) => execNodeCli(['scan', '--skip-local-models', '--json', ...args], opts);
    const preview = await scan('--data-dir', isolatedDir);
    assert.equal(preview.code, 0, preview.stderr);
    const target = path.join(isolatedDir, 'node-capabilities.json');
    assert.equal(JSON.parse(preview.stdout).configPath, target);
    assert.equal(fs.existsSync(target), false);
    const write = await scan(`--data-dir=${isolatedDir}`, '--write');
    assert.equal(write.code, 0, write.stderr);
    assert.equal(JSON.parse(write.stdout).written, true);
    assert.ok(fs.existsSync(target));
    const custom = path.join(isolatedDir, 'other.json');
    assert.equal(JSON.parse((await scan('--data-dir', isolatedDir, '--config', custom)).stdout).configPath, custom);
    const empty = await scan('--data-dir=  ', '--write');
    assert.equal(empty.code, 2);
    assert.match(JSON.parse(empty.stderr).error, /--data-dir/);
    assert.equal(fs.existsSync(hostConfig), false);
    assert.equal(JSON.parse((await scan()).stdout).configPath, hostConfig);
  });

  it('propagates --data-dir to node-setup-policy.json and node-setup-plans.json without touching host dirs', async () => {
    const { hostHome, hostXdg, hostConfigDir, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const poisonedHostPolicy = path.join(hostHome, '.leaf', NODE_SETUP_POLICY_FILENAME);
    fs.mkdirSync(path.dirname(poisonedHostPolicy), { recursive: true });
    fs.writeFileSync(
      poisonedHostPolicy,
      JSON.stringify({
        schemaVersion: 1,
        policyRev: 9,
        updatedAt: 1_700_000_000_000,
        defaultRuntimeId: 'codex',
        defaultModel: null,
        selectionOrigin: 'explicit_user',
        lastAppliedPlanId: null,
        configuredRuntimes: [
          { runtimeId: 'codex', model: null, configuredAt: 1_700_000_000_000, lastVerifiedAt: null, lastInferenceState: 'untested' },
        ],
        enrichment: { mcpAutoEnabled: false, primaryBrowserAutoEnabled: false, desktopControlAutoEnabled: false },
        cloud: { mode: 'disabled' },
      }),
      { mode: 0o600 },
    );

    const envWithHostOverrides: NodeJS.ProcessEnv = {
      ...baseEnv,
      LEAF_CONFIG_DIR: hostConfigDir,
      LEAF_NODE_SETUP_POLICY_PATH: path.join(hostConfigDir, 'override-policy.json'),
    };
    const drivers = makeRegistry([
      makeStubDriver('claude', 'unverified'),
      makeStubDriver('codex', 'unverified'),
    ]);
    const cliOpts: RunLeafNodeCliOptions = {
      env: envWithHostOverrides,
      homeDir: hostHome,
      setupDrivers: drivers,
      localNodeState: 'running',
      now: () => 1_700_000_000_000,
    };

    const docBefore = await execNodeCli(['doctor', '--data-dir', isolatedDir, '--json'], cliOpts);
    assert.equal(docBefore.code, 10);
    assert.equal((JSON.parse(docBefore.stdout) as DoctorReport).defaultRuntime, null);

    const planRes = await execNodeCli(['setup', '--plan', '--runtime', 'claude', '--data-dir', isolatedDir, '--json'], cliOpts);
    assert.equal(planRes.code, 0, planRes.stderr);
    const plan = JSON.parse(planRes.stdout) as SetupPlan;
    assert.equal(plan.selectedRuntimeId, 'claude');
    assert.equal(fs.existsSync(path.join(isolatedDir, NODE_SETUP_PLANS_FILENAME)), true);
    assert.equal(fs.existsSync(path.join(hostConfigDir, NODE_SETUP_PLANS_FILENAME)), false);
    assert.equal(fs.existsSync(path.join(hostXdg, 'leaf', NODE_SETUP_PLANS_FILENAME)), false);

    const applyRes = await execNodeCli(['setup', `--data-dir=${isolatedDir}`, `--apply=${plan.planId}`, '--json'], cliOpts);
    assert.equal(applyRes.code, 0, applyRes.stderr);
    const applied = JSON.parse(applyRes.stdout) as SetupApplyResult;
    assert.equal(applied.applied, true);
    assert.equal(applied.configPath, path.join(isolatedDir, NODE_SETUP_POLICY_FILENAME));
    assert.equal(fs.existsSync(path.join(isolatedDir, NODE_SETUP_POLICY_FILENAME)), true);
    assert.equal(fs.existsSync(path.join(hostConfigDir, NODE_SETUP_POLICY_FILENAME)), false);
    assert.equal(fs.existsSync(path.join(hostConfigDir, 'override-policy.json')), false);
    assert.equal(fs.existsSync(path.join(hostXdg, 'leaf', NODE_SETUP_POLICY_FILENAME)), false);

    const docAfter = await execNodeCli(['doctor', '--data-dir', isolatedDir, '--json'], cliOpts);
    assert.equal(docAfter.code, 0, docAfter.stdout);
    const docAfterJson = JSON.parse(docAfter.stdout) as DoctorReport;
    assert.equal(docAfterJson.defaultRuntime, 'claude');
    assert.equal(docAfterJson.status, 'configured_unverified');

    for (const bad of [
      ['setup', '--data-dir', '', '--plan'],
      ['setup', '--data-dir=   ', '--plan'],
      ['doctor', '--data-dir', '   '],
    ]) {
      const res = await execNodeCli(bad, cliOpts);
      assert.equal(res.code, 2, `Expected exit 2 for ${bad.join(' ')}`);
    }
  });

  it('respects explicit --config-dir alongside --data-dir without mutating unrelated dirs', async () => {
    const { root, hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const customConfigDir = path.join(root, 'custom-config');
    const cliOpts: RunLeafNodeCliOptions = {
      env: baseEnv,
      homeDir: hostHome,
      setupDrivers: makeRegistry([makeStubDriver('claude', 'unverified')]),
      localNodeState: 'running',
      now: () => 1_700_000_000_000,
    };

    const applyRes = await execNodeCli(
      ['setup', '--apply', '--runtime', 'claude', '--config-dir', customConfigDir, '--data-dir', isolatedDir, '--json'],
      cliOpts,
    );
    assert.equal(applyRes.code, 0, applyRes.stderr);
    const applied = JSON.parse(applyRes.stdout) as SetupApplyResult;
    assert.equal(applied.configPath, path.join(customConfigDir, NODE_SETUP_POLICY_FILENAME));
    assert.equal(fs.existsSync(path.join(customConfigDir, NODE_SETUP_POLICY_FILENAME)), true);
    assert.equal(fs.existsSync(path.join(isolatedDir, NODE_SETUP_POLICY_FILENAME)), false);
    assert.equal(fs.existsSync(path.join(isolatedDir, 'settings.json')), false);
    assert.equal(fs.existsSync(path.join(hostHome, '.leaf', 'settings.json')), false);
  });

  it('unifies policy storage: top-level leaf setup syncs node-setup-policy.json for CLI and local Ollama runtimes', async () => {
    const { root, hostHome, isolatedDir, binDir, baseEnv } = makeNodeSetupFixture();
    installAuthenticatedCli(binDir, 'claude');
    createFakeCliCredentials(hostHome, 'claude');

    const setupRes = await runLeafSetup({
      runtime: 'claude',
      model: 'claude-sonnet-4-5',
      dataDir: isolatedDir,
      homeDir: hostHome,
      env: baseEnv,
      skipLocalModels: true,
      fetchFn: createOfflineFetch(),
      now: () => 1_700_000_000_000,
    });
    assert.equal(setupRes.configured, true);
    const nodePolicyPath = path.join(isolatedDir, NODE_SETUP_POLICY_FILENAME);
    assert.equal(fs.existsSync(nodePolicyPath), true);
    assert.ok(setupRes.filesWritten.includes(nodePolicyPath));

    const persisted = JSON.parse(fs.readFileSync(nodePolicyPath, 'utf8'));
    assert.equal(persisted.defaultRuntimeId, 'claude');
    assert.equal(persisted.defaultModel, 'claude-sonnet-4-5');
    assert.equal(persisted.policyRev, 1);

    const cliOpts: RunLeafNodeCliOptions = {
      env: baseEnv,
      homeDir: hostHome,
      setupDrivers: makeRegistry([makeStubDriver('claude', 'unverified')]),
      localNodeState: 'running',
      now: () => 1_700_000_000_000,
    };

    const docRes = await execNodeCli(['doctor', '--data-dir', isolatedDir, '--json'], cliOpts);
    assert.equal(docRes.code, 0, docRes.stdout);
    const doc = JSON.parse(docRes.stdout) as DoctorReport;
    assert.equal(doc.defaultRuntime, 'claude');
    assert.equal(doc.status, 'configured_unverified');
    assert.equal(doc.checks.some((c) => c.reasonCode === 'NO_RUNTIME_SELECTED'), false);

    const planRes = await execNodeCli(['setup', '--plan', '--data-dir', isolatedDir, '--json'], cliOpts);
    assert.equal(planRes.code, 0);
    const plan = JSON.parse(planRes.stdout) as SetupPlan;
    assert.equal(plan.selectionSource, 'existing_default');
    assert.equal(plan.selectedRuntimeId, 'claude');
    assert.equal(plan.selectedModel, 'claude-sonnet-4-5');
    assert.equal(plan.basePolicyRev, 1);

    const ollamaDir = path.join(path.dirname(isolatedDir), 'ollama-data');
    const emptyBin = path.join(path.dirname(isolatedDir), 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    const fakePiAi = makeFakePiAiStub(root);
    const ollamaSetup = await runLeafSetup({
      runtime: 'auto',
      dataDir: ollamaDir,
      homeDir: hostHome,
      env: { ...baseEnv, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
      fetchFn: createOfflineFetch({
        'http://127.0.0.1:11434/api/tags': { status: 200, body: { models: [{ name: 'llama3.2' }] } },
      }),
      now: () => 1_700_000_000_000,
    });
    assert.equal(ollamaSetup.configured, true);
    const ollamaPolicy = JSON.parse(fs.readFileSync(path.join(ollamaDir, NODE_SETUP_POLICY_FILENAME), 'utf8'));
    assert.equal(ollamaPolicy.defaultRuntimeId, 'ollama');
    assert.equal(ollamaPolicy.defaultModel, 'llama3.2');
  });

  it('reads pre-existing settings.json read-only in leaf node doctor and syncs back on leaf node setup --apply', async () => {
    const { hostHome, isolatedDir, binDir, baseEnv } = makeNodeSetupFixture();
    makeFakeExecutable(binDir, 'codex', '#!/bin/sh\necho 1.0.0\n');
    createFakeCliCredentials(hostHome, 'codex');
    fs.mkdirSync(isolatedDir, { recursive: true });
    fs.writeFileSync(
      path.join(isolatedDir, 'settings.json'),
      JSON.stringify({ rootRuntime: 'codex-cli', projectRuntime: 'codex-cli', 'model.root': 'o3' }),
      { mode: 0o600 },
    );

    const cliOpts: RunLeafNodeCliOptions = {
      env: baseEnv,
      homeDir: hostHome,
      setupDrivers: makeRegistry([
        makeStubDriver('claude', 'unverified'),
        makeStubDriver('codex', 'unverified'),
      ]),
      localNodeState: 'running',
      now: () => 1_700_000_000_000,
    };

    const docRes = await execNodeCli(['doctor', '--data-dir', isolatedDir, '--json'], cliOpts);
    assert.equal(docRes.code, 0, docRes.stdout);
    const doc = JSON.parse(docRes.stdout) as DoctorReport;
    assert.equal(doc.defaultRuntime, 'codex');
    assert.equal(fs.existsSync(path.join(isolatedDir, NODE_SETUP_POLICY_FILENAME)), false);

    const reverseDir = path.join(path.dirname(isolatedDir), 'reverse-sync');
    const applyRes = await execNodeCli(
      ['setup', '--apply', '--runtime', 'codex', '--model', 'o3', '--data-dir', reverseDir, '--json'],
      cliOpts,
    );
    assert.equal(applyRes.code, 0, applyRes.stderr);
    const syncedSettings = JSON.parse(fs.readFileSync(path.join(reverseDir, 'settings.json'), 'utf8'));
    const syncedPolicy = JSON.parse(fs.readFileSync(path.join(reverseDir, 'policy.json'), 'utf8'));
    assert.equal(syncedSettings.rootRuntime, 'codex-cli');
    assert.equal(syncedSettings['model.root'], 'o3');
    assert.equal(syncedPolicy.defaultModel, 'codex-cli/o3');

    const topDoctor = await runLeafDoctor({
      dataDir: reverseDir,
      homeDir: hostHome,
      env: baseEnv,
      skipLocalModels: true,
      fetchFn: createOfflineFetch(),
    });
    assert.equal(topDoctor.runtimes.configured.rootRuntime, 'codex-cli');
    assert.equal(topDoctor.runtimes.configured.defaultModel, 'codex-cli/o3');
  });

  it('rewrites all invalid nextAction hints to executable leaf node commands that actually succeed', async () => {
    const { hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();

    assert.equal(rewriteNodeCliCommands('leaf setup'), 'leaf node setup --apply');
    assert.equal(rewriteNodeCliCommands('Re-run `leaf setup --plan --json` and apply.'), 'Re-run `leaf node setup --plan --json` and apply.');
    assert.equal(rewriteNodeCliCommands('Run `leaf setup --apply --runtime claude` now.'), 'Run `leaf node setup --apply --runtime claude` now.');
    assert.equal(rewriteNodeCliCommands('Install claude and re-run `leaf setup`.'), 'Install claude and re-run `leaf node setup --apply`.');
    assert.equal(rewriteNodeCliCommands('leaf doctor --verify-inference'), 'leaf node doctor --verify-inference');
    assert.equal(rewriteNodeCliCommands('Retry `leaf doctor` or increase --timeout-ms.'), 'Retry `leaf node doctor` or increase --timeout-ms.');
    assert.equal(rewriteNodeCliCommands('leaf node setup --plan --json'), 'leaf node setup --plan --json');
    assert.equal(rewriteNodeCliCommands('leaf node doctor --verify-inference'), 'leaf node doctor --verify-inference');

    const cliOpts: RunLeafNodeCliOptions = {
      env: baseEnv,
      homeDir: hostHome,
      setupDrivers: makeRegistry([makeStubDriver('claude', 'unverified')]),
      localNodeState: 'running',
      now: () => 1_700_000_000_000,
    };

    const docEmpty = await execNodeCli(['doctor', '--data-dir', isolatedDir, '--json'], cliOpts);
    assert.equal(docEmpty.code, 10);
    const docEmptyJson = JSON.parse(docEmpty.stdout) as DoctorReport;
    const selCheck = docEmptyJson.checks.find((c) => c.id === 'runtime.selection');
    assert.equal(selCheck?.nextAction, 'leaf node setup --apply');
    const human = await execNodeCli(['doctor', '--data-dir', isolatedDir], cliOpts);
    assert.match(human.stdout, /nextAction=leaf node setup --apply/);
    assert.doesNotMatch(docEmpty.stdout, /\bleaf (?:setup|doctor)\b/);

    const suggestedApplyArgs = selCheck!.nextAction!.replace(/^leaf node /, '').split(/\s+/);
    const applySuggested = await execNodeCli([...suggestedApplyArgs, '--data-dir', isolatedDir, '--json'], cliOpts);
    assert.equal(applySuggested.code, 0, applySuggested.stderr);

    const docReady = await execNodeCli(['doctor', '--data-dir', isolatedDir, '--json'], cliOpts);
    assert.equal(docReady.code, 0);
    const docReadyJson = JSON.parse(docReady.stdout) as DoctorReport;
    assert.equal(docReadyJson.defaultRuntime, 'claude');
    assert.equal(docReadyJson.checks.find((c) => c.id === 'runtime.inference')?.nextAction, 'leaf node doctor --verify-inference');
    assert.doesNotMatch(docReady.stdout, /\bleaf (?:setup|doctor)\b/);

    for (const extra of [['--json'], []]) {
      const missingRes = await execNodeCli(['setup', '--plan', '--runtime', 'nonexistent', '--data-dir', isolatedDir, ...extra], cliOpts);
      assert.equal(missingRes.code, 11);
      assert.match(missingRes.stdout, /leaf node setup --plan/);
      assert.doesNotMatch(missingRes.stdout, /\bleaf setup --plan/);
    }
    assert.equal((await execNodeCli(['setup', '--plan', '--data-dir', isolatedDir], cliOpts)).code, 0);

    const staleRes = await execNodeCli(['setup', '--apply', 'plan_stale_0000000000000000', '--data-dir', isolatedDir, '--json'], cliOpts);
    assert.equal(staleRes.code, 10);
    const staleJson = JSON.parse(staleRes.stdout) as { code: string; nextAction: string };
    assert.equal(staleJson.code, 'PLAN_ID_MISMATCH');
    assert.match(staleJson.nextAction, /leaf node setup --plan --json/);
    assert.doesNotMatch(staleJson.nextAction, /\bleaf setup --plan/);
    assert.equal((await execNodeCli(['setup', '--plan', '--json', '--data-dir', isolatedDir], cliOpts)).code, 0);

    const switchDir = path.join(path.dirname(isolatedDir), 'switch-data');
    fs.mkdirSync(switchDir, { recursive: true });
    fs.writeFileSync(
      path.join(switchDir, NODE_SETUP_POLICY_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        policyRev: 1,
        updatedAt: 1_700_000_000_000,
        defaultRuntimeId: 'claude',
        defaultModel: null,
        selectionOrigin: 'explicit_user',
        lastAppliedPlanId: null,
        configuredRuntimes: [
          { runtimeId: 'claude', model: null, configuredAt: 1_700_000_000_000, lastVerifiedAt: null, lastInferenceState: 'untested' },
        ],
        enrichment: { mcpAutoEnabled: false, primaryBrowserAutoEnabled: false, desktopControlAutoEnabled: false },
        cloud: { mode: 'disabled' },
      }),
      { mode: 0o600 },
    );
    const switchOpts: RunLeafNodeCliOptions = {
      ...cliOpts,
      setupDrivers: makeRegistry([
        makeStubDriver('claude', 'unavailable', { reasonCode: 'RUNTIME_UNAVAILABLE' }),
        makeStubDriver('codex', 'unverified'),
      ]),
    };
    const blockedSwitch = await execNodeCli(['setup', '--apply', '--data-dir', switchDir, '--json'], switchOpts);
    assert.equal(blockedSwitch.code, 13);
    const blockedJson = JSON.parse(blockedSwitch.stdout) as SetupApplyResult;
    assert.match(blockedJson.nextAction ?? '', /leaf node setup --apply --runtime codex/);
    assert.doesNotMatch(blockedSwitch.stdout, /\bleaf setup --apply/);
    assert.ok(blockedJson.warnings.some((w) => w.nextAction?.includes('leaf node setup --apply --runtime codex')));

    const execSwitch = await execNodeCli(['setup', '--apply', '--runtime', 'codex', '--data-dir', switchDir, '--json'], switchOpts);
    assert.equal(execSwitch.code, 0, execSwitch.stderr);
    assert.equal((JSON.parse(execSwitch.stdout) as SetupApplyResult).policy.defaultRuntimeId, 'codex');

    const timeoutDir = path.join(path.dirname(isolatedDir), 'timeout-data');
    const timeoutDoc = await execNodeCli(
      ['doctor', '--data-dir', timeoutDir, '--json'],
      { ...cliOpts, setupDrivers: makeRegistry([makeStubDriver('claude', 'unavailable', { reasonCode: 'INSPECT_TIMEOUT' })]) },
    );
    assert.equal(timeoutDoc.code, 14);
    assert.match(timeoutDoc.stdout, /leaf node doctor/);
    assert.doesNotMatch(timeoutDoc.stdout, /\bleaf doctor\b/);
  });

  it('exposes --data-dir in leaf node help and isolates subprocess leaf node doctor', () => {
    const { hostHome, hostXdg, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const hostPolicy = path.join(hostHome, '.leaf', NODE_SETUP_POLICY_FILENAME);
    fs.mkdirSync(path.dirname(hostPolicy), { recursive: true });
    fs.writeFileSync(
      hostPolicy,
      JSON.stringify({
        schemaVersion: 1,
        policyRev: 1,
        updatedAt: 1_700_000_000_000,
        defaultRuntimeId: 'claude',
        defaultModel: null,
        selectionOrigin: 'explicit_user',
        lastAppliedPlanId: null,
        configuredRuntimes: [
          { runtimeId: 'claude', model: null, configuredAt: 1_700_000_000_000, lastVerifiedAt: null, lastInferenceState: 'untested' },
        ],
        enrichment: { mcpAutoEnabled: false, primaryBrowserAutoEnabled: false, desktopControlAutoEnabled: false },
        cloud: { mode: 'disabled' },
      }),
      { mode: 0o600 },
    );

    const leafBin = path.resolve(import.meta.dirname, '../bin/leaf.mjs');
    const runLeaf = (...args: string[]) =>
      spawnSync(process.execPath, [leafBin, ...args], {
        env: { ...baseEnv, XDG_DATA_HOME: hostXdg },
        encoding: 'utf8',
        timeout: 15_000,
      });

    for (const helpArgs of [['--help'], ['node', '--help']]) {
      const help = runLeaf(...helpArgs);
      assert.equal(help.status, 0);
      assert.match(help.stdout, /leaf node setup[^\n]*--data-dir <dir>/);
    }

    const doc = runLeaf('node', 'doctor', '--data-dir', isolatedDir, '--json');
    const report = JSON.parse(doc.stdout) as DoctorReport;
    assert.equal(report.defaultRuntime, null, 'Isolated --data-dir must not leak host ~/.leaf policy');
    assert.doesNotMatch(doc.stdout, /\bleaf (?:setup|doctor)\b/);
  });

  it('unpaired and paired nodes can diagnose and verify without local Kernel IPC', async () => {
    const { isolatedDir, baseEnv } = makeNodeSetupFixture();
    const opts = { env: baseEnv, setupDrivers: makeRegistry([makeStubDriver('agy', 'unverified')]) };
    const flags = ['--data-dir', isolatedDir, '--json'];
    const doctor = ['doctor', ...flags];
    const erroredLocal = await execNodeCli(doctor, { ...opts, localNodeState: 'error' });
    assert.equal(erroredLocal.code, 20);
    assert.equal(JSON.parse(erroredLocal.stdout).checks[0].reasonCode, 'LOCAL_NODE_UNAVAILABLE');

    const unpairedBeforeSetup = await execNodeCli(doctor, opts);
    assert.equal(unpairedBeforeSetup.code, 10, unpairedBeforeSetup.stdout);
    const unpairedBeforeReport: DoctorReport = JSON.parse(unpairedBeforeSetup.stdout);
    assert.equal(unpairedBeforeReport.cloud, 'disabled');
    assert.equal(unpairedBeforeReport.localNode, 'stopped');
    assert.equal(unpairedBeforeReport.checks[0]?.id, 'local.kernel');
    assert.equal(unpairedBeforeReport.checks[0]?.status, 'skipped');
    assert.equal(unpairedBeforeReport.checks[0]?.reasonCode, 'LOCAL_KERNEL_NOT_REQUIRED');
    assert.match(unpairedBeforeReport.checks[0]?.nextAction ?? '', /leaf node pair --url <gateway-url> --code <code>/);

    fs.mkdirSync(isolatedDir, { recursive: true });
    fs.writeFileSync(resolveRemoteNodeIdentityPath({ dataDir: isolatedDir, env: baseEnv }), JSON.stringify({
      schemaVersion: 1, nodeId: 'paired-node', credentialId: 'test-id', keyAlg: 'ed25519',
      ...generateNodeEd25519Keypair(), pairedAt: Date.now(),
      baseUrl: 'http://127.0.0.1:3140', wsUrl: 'ws://127.0.0.1:3140/ws/node',
    }), { mode: 0o600 });
    const paired = await execNodeCli(doctor, opts);
    assert.equal(paired.code, 10, paired.stdout);
    const report: DoctorReport = JSON.parse(paired.stdout);
    assert.equal(report.cloud, 'paired');
    assert.equal(report.localNode, 'unknown');
    assert.equal(report.checks.find((c) => c.id === 'local.kernel')?.status, 'skipped');
    assert.equal(report.checks.find((c) => c.id === 'remote.connection')?.status, 'skipped');
    assert.equal(report.candidates[0].runtimeId, 'agy');

    const plan = await execNodeCli(['setup', '--plan', ...flags], opts);
    assert.equal(plan.code, 0, plan.stderr);
    const applied = await execNodeCli(['setup', '--apply', JSON.parse(plan.stdout).planId, ...flags], opts);
    assert.equal(applied.code, 0, applied.stderr);
    const verified = await execNodeCli([...doctor, '--verify-inference'], opts);
    assert.equal(verified.code, 0, verified.stdout);
    assert.equal(JSON.parse(verified.stdout).inference, 'succeeded');
  });

  it('projects unified node doctor registry, runtime option lists, and command hints from provider-descriptors', async () => {
    const registry = createUnifiedNodeRuntimeDriverRegistry();
    assert.deepEqual(
      registry.list().map((driver) => driver.id),
      [...doctorOrder],
      'Unified node doctor registry must match canonical doctorOrder from @leaf/platform/provider-descriptors',
    );

    const expectedComma = formatUnifiedNodeRuntimeIds('comma');
    const expectedOr = formatUnifiedNodeRuntimeIds('or');
    assert.equal(expectedComma, doctorOrder.join(', '));
    assert.equal(
      rewriteNodeCliCommands('Install a supported local runtime (claude, codex, gemini, agy, ollama, or lmstudio) and run `leaf setup`.'),
      `Install a supported local runtime (${expectedOr}) and run \`leaf node setup --apply\`.`,
    );
    assert.equal(
      rewriteNodeCliCommands('Select a supported runtime (future-a, future-b, or future-c).'),
      `Select a supported runtime (${expectedOr}).`,
    );
    assert.equal(
      rewriteNodeCliCommands(`Select a supported runtime (${expectedOr}).`),
      `Select a supported runtime (${expectedOr}).`,
    );

    const help = await execNodeCli(['--help']);
    assert.equal(help.code, 0, help.stderr);
    assert.ok(
      help.stdout.includes(`Explicit runtime driver id for \`setup\` (e.g. ${expectedComma})`),
      `Expected leaf node --help to project runtime ids from doctorOrder:\n${help.stdout}`,
    );
  });

  it('enforces vendorEnvRules("cli") origin boundaries in leaf setup across official, vendor, and loopback env vars', async () => {
    const cliRules = vendorEnvRules('cli');
    assert.equal(cliRules.length, 33);
    const { root, hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const fakePiAi = makeFakePiAiStub(root);
    const dummyKey = ['test', 'vendor', 'token', '012345'].join('-');
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      LEAF_PI_AI_PATH: fakePiAi,
      DEEPSEEK_API_KEY: dummyKey,
      GEMINI_API_KEY: dummyKey,
      OLLAMA_API_KEY: dummyKey,
      LMSTUDIO_API_KEY: dummyKey,
    };

    // DeepSeek key rejected on foreign origin, accepted on official api.deepseek.com
    await assert.rejects(
      () =>
        runLeafSetup({
          runtime: 'api',
          provider: 'custom',
          baseUrl: 'https://foreign.example/v1',
          model: 'deepseek-chat',
          apiKeyEnv: 'DEEPSEEK_API_KEY',
          dataDir: path.join(isolatedDir, 'ds-bad'),
          homeDir: hostHome,
          env,
          skipLocalModels: true,
        }),
      /restricted to its official origin/,
    );
    const dsOk = await runLeafSetup({
      runtime: 'api',
      provider: 'custom',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
      dataDir: path.join(isolatedDir, 'ds-ok'),
      homeDir: hostHome,
      env,
      skipLocalModels: true,
    });
    assert.equal(dsOk.ok, true);
    assert.equal(dsOk.apiKeyEnv, 'DEEPSEEK_API_KEY');

    // Gemini key rejected on foreign origin, accepted on official native Gemini origin
    await assert.rejects(
      () =>
        runLeafSetup({
          runtime: 'api',
          provider: 'custom',
          baseUrl: 'https://foreign.example/v1',
          model: 'gemini-3-flash',
          apiKeyEnv: 'GEMINI_API_KEY',
          dataDir: path.join(isolatedDir, 'gem-bad'),
          homeDir: hostHome,
          env,
          skipLocalModels: true,
        }),
      /restricted to its official origin/,
    );
    const gemOk = await runLeafSetup({
      runtime: 'api',
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKeyEnv: 'GEMINI_API_KEY',
      dataDir: path.join(isolatedDir, 'gem-ok'),
      homeDir: hostHome,
      env,
      skipLocalModels: true,
    });
    assert.equal(gemOk.ok, true);
    assert.equal(gemOk.apiKeyEnv, 'GEMINI_API_KEY');

    // Ollama & LM Studio keys rejected on foreign origin, accepted on loopback
    for (const envName of ['OLLAMA_API_KEY', 'LMSTUDIO_API_KEY'] as const) {
      await assert.rejects(
        () =>
          runLeafSetup({
            runtime: 'api',
            provider: 'custom',
            baseUrl: 'https://foreign.example/v1',
            model: 'local-model',
            apiKeyEnv: envName,
            dataDir: path.join(isolatedDir, `${envName}-bad`),
            homeDir: hostHome,
            env,
            skipLocalModels: true,
          }),
        /restricted to its official origin/,
      );
    }
    const lmLoopbackOk = await runLeafSetup({
      runtime: 'api',
      provider: 'custom',
      baseUrl: 'http://127.0.0.1:41990/v1',
      model: 'local-model',
      apiKeyEnv: 'LMSTUDIO_API_KEY',
      dataDir: path.join(isolatedDir, 'lm-loopback-ok'),
      homeDir: hostHome,
      env,
      fetchFn: createOfflineFetch({
        'http://127.0.0.1:41990/v1/models': { status: 200, body: { data: [{ id: 'local-model' }] } },
      }),
    });
    assert.equal(lmLoopbackOk.ok, true);
    assert.equal(lmLoopbackOk.apiKeyEnv, 'LMSTUDIO_API_KEY');
  });

  it('preserves saved custom LM Studio port against other running local servers and keeps doctor and node setup --plan read-only on config files', async () => {
    const { root, hostHome, isolatedDir, baseEnv } = makeNodeSetupFixture();
    const env = { ...baseEnv, LEAF_PI_AI_PATH: makeFakePiAiStub(root) };
    const customOrigin = 'http://127.0.0.1:41934';
    const initialSetup = await runLeafSetup({
      homeDir: hostHome,
      dataDir: isolatedDir,
      runtime: 'auto',
      env: { ...env, LMSTUDIO_HOST: customOrigin },
      fetchFn: createOfflineFetch({
        [`${customOrigin}/v1/models`]: { status: 200, body: { data: [{ id: 'qwen-local' }] } },
      }),
    });
    assert.equal(initialSetup.ok, true);
    assert.equal(initialSetup.baseUrl, `${customOrigin}/v1`);

    const configFiles = [
      path.join(isolatedDir, 'settings.json'),
      path.join(isolatedDir, 'policy.json'),
      path.join(isolatedDir, 'provider-keys.json'),
      path.join(isolatedDir, NODE_SETUP_POLICY_FILENAME),
    ];
    const beforeContents = Object.fromEntries(configFiles.map((f) => [f, fs.readFileSync(f, 'utf8')]));

    // Another running Ollama (:11434) and default LM Studio (:1234) MUST NOT hijack the saved :41934 port.
    const otherServersRunning = createOfflineFetch({
      'http://127.0.0.1:11434/api/tags': { status: 200, body: { models: [{ name: 'llama3.2' }] } },
      'http://127.0.0.1:1234/v1/models': { status: 200, body: { data: [{ id: 'other-lm' }] } },
    });
    const report = await runLeafDoctor({
      homeDir: hostHome,
      dataDir: isolatedDir,
      env,
      fetchFn: otherServersRunning,
    });
    assert.equal(report.ready, false);
    assert.equal(report.runtimes.localModels.find((m) => m.provider === 'lmstudio')?.baseUrl, customOrigin);
    assert.match(formatLeafDoctorHuman(report), /LM Studio.*41934.*unreachable/i);

    // Dry-run plan (`leaf node setup --plan`) must not mutate settings.json, policy.json, provider-keys.json, or node-setup-policy.json.
    const planRes = await execNodeCli(['setup', '--plan', '--data-dir', isolatedDir, '--json'], {
      env,
      homeDir: hostHome,
      setupDrivers: makeRegistry([makeStubDriver('lmstudio', 'unverified')]),
      localNodeState: 'running',
      now: () => 1_700_000_000_000,
    });
    assert.equal(planRes.code, 0, planRes.stderr);

    for (const f of configFiles) {
      assert.equal(fs.readFileSync(f, 'utf8'), beforeContents[f], `${path.basename(f)} must remain unchanged`);
    }
  });

  it('leaf setup --runtime auto authorizes all ready CLIs in preference order and explicit selection narrows the list', async () => {
    const { hostHome, isolatedDir, binDir, baseEnv } = makeNodeSetupFixture();
    const workspaceDir = path.join(hostHome, 'cli-proj');
    fs.mkdirSync(workspaceDir, { recursive: true });
    const settingsPath = path.join(isolatedDir, 'settings.json');
    const setup = async (runtime: string, expectedCode = 0) => {
      const io = captureIo();
      const code = await runLeafSetupCli(
        ['--runtime', runtime, '--workspace', workspaceDir, '--data-dir', isolatedDir, '--home', hostHome, '--skip-local-models', '--json'],
        {
          env: baseEnv,
          fetchFn: createOfflineFetch(),
          stdout: io.stdoutFn,
          stderr: io.stderrFn,
        },
      );
      assert.equal(code, expectedCode, io.stdout + io.stderr);
      return JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    };

    makeFakeExecutable(binDir, 'opencode');
    const unreadyIo = captureIo();
    const unreadyCode = await runLeafSetupCli(
      ['--runtime', 'auto', '--workspace', workspaceDir, '--data-dir', isolatedDir, '--home', hostHome, '--skip-local-models', '--json'],
      {
        env: baseEnv,
        fetchFn: createOfflineFetch(),
        stdout: unreadyIo.stdoutFn,
        stderr: unreadyIo.stderrFn,
      },
    );
    assert.equal(unreadyCode, 1, unreadyIo.stdout + unreadyIo.stderr);
    const unreadyResult = JSON.parse(unreadyIo.stdout) as LeafSetupResult;
    assert.equal(unreadyResult.configured, false);
    assert.deepEqual(unreadyResult.filesWritten, []);
    assert.equal(fs.existsSync(settingsPath), false);
    assert.equal(fs.existsSync(path.join(isolatedDir, 'policy.json')), false);

    installAuthenticatedCli(binDir, 'codex');
    installAuthenticatedCli(binDir, 'claude');
    const auto = await setup('auto');
    assert.equal(auto.rootRuntime, 'claude-cli');
    assert.equal(auto.projectRuntime, 'claude-cli');
    assert.deepEqual(auto['desktop.imports'].codingCliIds, ['cli-claude-code', 'cli-codex']);
    assert.equal(auto['desktop.imports'].primaryCodingCliId, 'cli-claude-code');
    assert.equal(readCliDispatchBlockReason(settingsPath, 'codex'), undefined);
    assert.match(readCliDispatchBlockReason(settingsPath, 'opencode') ?? '', /^cli_not_authorized/);

    const offline = { ...baseEnv, LEAF_SKIP_CLI_AUTH_PROBE: '1' };
    const retry = async (runtime: 'auto' | 'codex') => runLeafSetup({
      runtime, dataDir: isolatedDir, homeDir: hostHome, env: offline, skipLocalModels: true, fetchFn: createOfflineFetch(),
    });
    const repeated = await retry('auto');
    assert.equal(repeated.ok, true);
    assert.equal(repeated.selectedRuntime, 'claude');
    assert.equal(repeated.doctor.checks.find(c => c.id === 'execution_backend')?.status, 'warn');
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8'))['desktop.imports'], auto['desktop.imports']);

    const explicit = await setup('codex');
    assert.deepEqual(explicit['desktop.imports'].codingCliIds, ['cli-codex']);
    assert.equal(explicit['desktop.imports'].primaryCodingCliId, 'cli-codex');
    assert.match(readCliDispatchBlockReason(settingsPath, 'claude') ?? '', /^cli_not_authorized/);
    for (const runtime of ['auto', 'codex'] as const) {
      const rerun = await retry(runtime);
      assert.equal(rerun.ok, true);
      assert.equal(rerun.selectedRuntime, 'codex');
      assert.equal(rerun.doctor.runtimes.configured.onboardingCompleted, true);
      assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8'))['desktop.imports'], explicit['desktop.imports']);
    }
  });

  it('uses only fresh matching auth evidence when live status is unknown and never overrides sign-out', async () => {
    const { hostHome, isolatedDir, binDir, baseEnv } = makeNodeSetupFixture();
    const binaryPath = installSignedOutCli(binDir, 'codex');
    const now = 1_700_000_000_000;
    const env = { ...baseEnv, LEAF_SKIP_CLI_AUTH_PROBE: '1', CODEX_API_KEY: 'private-test-value' };
    const opts = {
      dataDir: isolatedDir, homeDir: hostHome, env, skipLocalModels: true, fetchFn: createOfflineFetch(), now: () => now,
    };
    const cold = await runLeafDoctor(opts);
    const codex = cold.runtimes.clis.find(c => c.id === 'codex')!;
    assert.equal(codex.authStatus, 'unknown');
    assert.equal(codex.hasCredentialFile, false);
    assert.ok(codex.detectionNote);
    const human = formatLeafDoctorHuman(cold);
    assert.ok(human.includes(codex.detectionNote));
    assert.doesNotMatch(human, /not logged in|codex login|private-test-value/i);
    for (const id of ['local_runtimes', 'execution_backend']) {
      assert.equal(cold.checks.find(c => c.id === id)?.status, 'warn');
    }
    const cache = writeCliProbeDiskCache({
      cliId: 'cli-codex', binaryPath, cwd: hostHome, env: { ...env, LEAF_DATA_DIR: isolatedDir },
      data: { authState: 'authenticated' }, now: opts.now, dynamicLauncherTtlMs: 86_400_000,
    });
    assert.equal(cache.written, true);
    const cacheBefore = fs.readFileSync(cache.cachePath!, 'utf8');
    const otherDir = await runLeafDoctor({
      ...opts, dataDir: binDir, env: { ...env, LEAF_CLI_PROBE_CACHE_PATH: cache.cachePath },
    });
    assert.equal(otherDir.runtimes.clis.find(c => c.id === 'codex')?.authStatus, 'unknown');
    for (const runtime of ['auto', 'codex'] as const) {
      const warm = await runLeafSetup({ ...opts, runtime });
      assert.equal(warm.ok, true);
      assert.equal(warm.selectedRuntime, 'codex');
      assert.equal(warm.doctor.runtimes.clis.find(c => c.id === 'codex')?.authStatus, 'authenticated');
      assert.doesNotMatch(warm.warnings.join(' '), /not logged in|unconfirmed/);
    }
    const stale = await runLeafDoctor({ ...opts, now: () => now + 301_000 });
    assert.equal(stale.runtimes.clis.find(c => c.id === 'codex')?.authStatus, 'unknown');
    assert.equal(stale.checks.find(c => c.id === 'execution_backend')?.status, 'warn');
    assert.equal(stale.ready, true, 'a temporary outage should not invalidate a completed setup');
    const signedOut = await runLeafDoctor({ ...opts, env: baseEnv });
    assert.equal(signedOut.runtimes.clis.find(c => c.id === 'codex')?.authStatus, 'unauthenticated');
    assert.equal(signedOut.checks.find(c => c.id === 'execution_backend')?.status, 'fail');
    assert.equal(signedOut.ready, false);
    assert.equal(fs.readFileSync(cache.cachePath!, 'utf8'), cacheBefore);
  });

  it('honors --timeout-ms in doctor and both setup paths without treating a slow CLI as signed out',
    { skip: process.platform === 'win32' }, async () => {
      const { hostHome, isolatedDir, binDir, baseEnv } = makeNodeSetupFixture();
      makeFakeExecutable(binDir, 'codex', '#!/bin/sh\n/bin/sleep 0.35\necho "Logged in"\n');
      const args = ['--data-dir', isolatedDir, '--home', hostHome, '--skip-local-models', '--json'];
      const io = captureIo();
      const hooks = { env: baseEnv, fetchFn: createOfflineFetch(), stdout: io.stdoutFn, stderr: io.stderrFn };
      assert.equal(await runLeafDoctorCli(args, hooks), 0, io.stderr);
      const fast = [...args, '--timeout-ms', '50'];
      for (const runtime of ['auto', 'codex']) {
        const output = captureIo();
        const code = await runLeafSetupCli([...fast, '--runtime', runtime], { ...hooks, stdout: output.stdoutFn });
        assert.equal(code, 1, io.stderr);
        const result = JSON.parse(output.stdout) as LeafSetupResult;
        assert.match(result.warnings.join(' '), /unconfirmed/i);
        assert.doesNotMatch(output.stdout, /not logged in|codex login/i);
        assert.equal(result.doctor.runtimes.clis.find(c => c.id === 'codex')?.authStatus, 'unknown');
        assert.equal(result.doctor.checks.find(c => c.id === 'execution_backend')?.status, 'warn');
        assert.equal(result.doctor.runtimes.configured.onboardingCompleted, false);
        assert.equal(result.configured, false);
        assert.deepEqual(result.filesWritten, []);
        assert.equal(fs.existsSync(path.join(isolatedDir, 'settings.json')), false);
        assert.equal(fs.existsSync(path.join(isolatedDir, 'policy.json')), false);
      }
    });

  it('syncs desktop.imports.codingCliIds when first CLI login probe times out and second succeeds, allowing runTurnLoop to dispatch the first message',
    { skip: process.platform === 'win32' }, async () => {
      const { hostHome, isolatedDir, binDir, baseEnv } = makeNodeSetupFixture();
      const workspaceDir = path.join(hostHome, 'codex-proj');
      fs.mkdirSync(workspaceDir, { recursive: true });
      const markerPath = path.join(hostHome, 'codex-first-probe-seen');
      makeFakeExecutable(
        binDir,
        'codex',
        [
          '#!/bin/sh',
          'if [ "$*" = "--version" ]; then echo "codex 1.0.0"; exit 0; fi',
          '[ "$*" = "login status" ] || exit 1',
          `marker=${JSON.stringify(markerPath)}`,
          'if [ ! -f "$marker" ]; then',
          '  : > "$marker"',
          '  /bin/sleep 1.2',
          'fi',
          'echo "Logged in using ChatGPT"',
        ].join('\n') + '\n',
      );
      const args = [
        '--runtime', 'auto',
        '--workspace', workspaceDir,
        '--data-dir', isolatedDir,
        '--home', hostHome,
        '--skip-local-models',
        '--timeout-ms', '500',
        '--json',
      ];
      const io = captureIo();
      const code = await runLeafSetupCli(args, {
        env: baseEnv,
        fetchFn: createOfflineFetch(),
        stdout: io.stdoutFn,
        stderr: io.stderrFn,
      });
      assert.equal(code, 0, io.stdout + io.stderr);
      assert.equal(fs.existsSync(markerPath), true, 'expected first login status probe to run and time out');

      const result = JSON.parse(io.stdout) as LeafSetupResult;
      assert.equal(result.ok, true);
      assert.equal(result.selectedRuntime, 'codex');
      assert.equal(result.rootRuntime, 'codex-cli');
      assert.equal(result.doctor.ready, true);
      assert.equal(result.doctor.checks.find((c) => c.id === 'execution_backend')?.status, 'ok');
      assert.equal(result.doctor.runtimes.configured.onboardingCompleted, true);
      assert.doesNotMatch(result.warnings.join(' '), /unconfirmed|not logged in/i);

      const settingsPath = path.join(isolatedDir, 'settings.json');
      const policyFilePath = path.join(isolatedDir, 'policy.json');
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.equal(settings.rootRuntime, 'codex-cli');
      assert.equal(settings.onboardingCompleted, true);
      assert.deepEqual(settings['desktop.imports']?.codingCliIds, ['cli-codex']);
      assert.equal(settings['desktop.imports']?.primaryCodingCliId, 'cli-codex');
      assert.equal(readCliDispatchBlockReason(settingsPath, 'codex'), undefined);

      const doctorAfter = await runLeafDoctor({
        dataDir: isolatedDir,
        homeDir: hostHome,
        env: baseEnv,
        skipLocalModels: true,
        fetchFn: createOfflineFetch(),
      });
      assert.equal(doctorAfter.ready, true);
      assert.equal(doctorAfter.checks.find((c) => c.id === 'execution_backend')?.status, 'ok');

      // End-to-end verification through real Kernel + BoundaryClient + runTurnLoop
      const kernel = await startCtxKernel({
        serverOptions: { groupCommitMs: 2, idleSweepIntervalMs: 0 },
        actors: [{ id: 'agent1', kind: 'root', name: 'Leaf', status: 'idle', model: null }],
      });
      const client = new BoundaryClient(kernel.socketPath);
      await client.connect();
      const store = new ReadOnlyLocalStore({ dbPath: kernel.dbPath, tracesDir: kernel.tracesDir });
      try {
        await client.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'message', payload: { text: 'hello' } },
        });
        let executorCalls = 0;
        const summary = await runTurnLoop({
          dbPath: kernel.dbPath,
          tracesDir: kernel.tracesDir,
          socketPath: kernel.socketPath,
          settingsPath,
          policyFilePath,
          actorId: 'agent1',
          sessionId: 'agent1',
          env: {
            HOME: hostHome,
            PATH: baseEnv.PATH,
            LEAF_DATA_DIR: isolatedDir,
            LEAF_STATE_DB: kernel.dbPath,
            LEAF_TRACES_DIR: kernel.tracesDir,
            LEAF_KERNEL_SOCK: kernel.socketPath,
          },
          existingStore: store,
          existingClient: client,
          agyCliExecutor: async (req) => {
            executorCalls++;
            req.onEvent({ type: 'result', sessionId: 'codex-session-1', result: 'ok' });
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        });
        assert.equal(summary.status, 'completed', `expected completed turn, got: ${JSON.stringify(summary)}`);
        assert.equal(executorCalls, 1, 'expected first message to reach CLI executor without cli_not_authorized');
        const userRow = store.db.prepare(
          "SELECT drained_at FROM inbox WHERE target_actor_id='agent1' AND sender_id='user'",
        ).get() as { drained_at?: number | null } | undefined;
        assert.ok(userRow?.drained_at, 'expected first user message to be drained');

        // Negative control: revoking codingCliIds on the same settings.json blocks codex dispatch
        fs.writeFileSync(
          settingsPath,
          JSON.stringify({
            ...settings,
            'desktop.imports': { ...settings['desktop.imports'], codingCliIds: [] },
          }),
        );
        await client.request({
          op: 'inbox.post',
          message: { targetActorId: 'agent1', senderId: 'user', kind: 'message', payload: { text: 'second' } },
        });
        const blockedSummary = await runTurnLoop({
          dbPath: kernel.dbPath,
          tracesDir: kernel.tracesDir,
          socketPath: kernel.socketPath,
          settingsPath,
          policyFilePath,
          actorId: 'agent1',
          sessionId: 'agent1',
          env: {
            HOME: hostHome,
            PATH: baseEnv.PATH,
            LEAF_DATA_DIR: isolatedDir,
            LEAF_STATE_DB: kernel.dbPath,
            LEAF_TRACES_DIR: kernel.tracesDir,
            LEAF_KERNEL_SOCK: kernel.socketPath,
          },
          existingStore: store,
          existingClient: client,
          agyCliExecutor: async (req) => {
            executorCalls++;
            req.onEvent({ type: 'result', sessionId: 'codex-session-2', result: 'unexpected' });
            return { exitCode: 0, stdout: '', stderr: '' };
          },
        });
        assert.equal(blockedSummary.status, 'blocked');
        assert.match(blockedSummary.reason ?? '', /^cli_not_authorized:codex\b/);
        assert.equal(executorCalls, 1, 'revoked codingCliIds must block codex dispatch before executor');
      } finally {
        store.close();
        await client.close();
        await kernel.close();
        fs.rmSync(kernel.dir, { recursive: true, force: true });
      }
    });

  it('reconciles secondary CLI authorization on second probe while preserving desktop.imports fields',
    { skip: process.platform === 'win32' }, async () => {
      const { hostHome, isolatedDir, binDir, baseEnv } = makeNodeSetupFixture();
      fs.mkdirSync(isolatedDir, { recursive: true });
      const settingsPath = path.join(isolatedDir, 'settings.json');
      fs.writeFileSync(
        settingsPath,
        JSON.stringify({
          'desktop.imports': {
            mcpServerIds: ['mcp-linear'],
            gitRepoIds: ['repo-leaf'],
          },
        }),
      );
      installAuthenticatedCli(binDir, 'claude');
      const markerPath = path.join(isolatedDir, 'codex-secondary-probe-seen');
      makeFakeExecutable(
        binDir,
        'codex',
        [
          '#!/bin/sh',
          'if [ "$*" = "--version" ]; then echo "codex 1.0.0"; exit 0; fi',
          '[ "$*" = "login status" ] || exit 1',
          `marker=${JSON.stringify(markerPath)}`,
          'if [ ! -f "$marker" ]; then',
          '  : > "$marker"',
          '  /bin/sleep 1.2',
          'fi',
          'echo "Logged in using ChatGPT"',
        ].join('\n') + '\n',
      );

      const res = await runLeafSetup({
        runtime: 'auto',
        dataDir: isolatedDir,
        homeDir: hostHome,
        env: baseEnv,
        skipLocalModels: true,
        timeoutMs: 500,
        fetchFn: createOfflineFetch(),
      });
      assert.equal(res.ok, true);
      assert.equal(res.selectedRuntime, 'claude');
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.deepEqual(settings['desktop.imports']?.codingCliIds, ['cli-claude-code', 'cli-codex']);
      assert.equal(settings['desktop.imports']?.primaryCodingCliId, 'cli-claude-code');
      assert.deepEqual(settings['desktop.imports']?.mcpServerIds, ['mcp-linear']);
      assert.deepEqual(settings['desktop.imports']?.gitRepoIds, ['repo-leaf']);
      assert.equal(readCliDispatchBlockReason(settingsPath, 'claude'), undefined);
      assert.equal(readCliDispatchBlockReason(settingsPath, 'codex'), undefined);
    });

  it('leaf doctor fails closed when configured CLI rootRuntime is unauthorized in desktop.imports.codingCliIds and auto setup repairs it', async () => {
    const { hostHome, isolatedDir, binDir, baseEnv } = makeNodeSetupFixture();
    fs.mkdirSync(isolatedDir, { recursive: true });
    installAuthenticatedCli(binDir, 'codex');
    const settingsPath = path.join(isolatedDir, 'settings.json');
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        onboardingCompleted: true,
        rootRuntime: 'codex-cli',
        projectRuntime: 'codex-cli',
        'desktop.imports': {
          codingCliIds: [],
        },
      }),
    );

    const onlineDoctor = await runLeafDoctor({
      dataDir: isolatedDir,
      homeDir: hostHome,
      env: baseEnv,
      skipLocalModels: true,
      fetchFn: createOfflineFetch(),
    });
    assert.equal(onlineDoctor.ready, false);
    const onlineBackend = onlineDoctor.checks.find((c) => c.id === 'execution_backend');
    assert.equal(onlineBackend?.status, 'fail');
    assert.match(onlineBackend?.detail ?? '', /not authorized.*codingCliIds/i);
    assert.match(onlineBackend?.fix ?? '', /leaf setup/i);

    const offlineDoctor = await runLeafDoctor({
      dataDir: isolatedDir,
      homeDir: hostHome,
      env: { ...baseEnv, LEAF_SKIP_CLI_AUTH_PROBE: '1' },
      skipLocalModels: true,
      fetchFn: createOfflineFetch(),
    });
    assert.equal(offlineDoctor.ready, false);
    const offlineBackend = offlineDoctor.checks.find((c) => c.id === 'execution_backend');
    assert.equal(offlineBackend?.status, 'fail');
    assert.match(offlineBackend?.detail ?? '', /not authorized.*codingCliIds/i);

    const repaired = await runLeafSetup({
      runtime: 'auto',
      dataDir: isolatedDir,
      homeDir: hostHome,
      env: baseEnv,
      skipLocalModels: true,
      fetchFn: createOfflineFetch(),
    });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.doctor.ready, true);
    const repairedSettings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(repairedSettings['desktop.imports']?.codingCliIds, ['cli-codex']);
    assert.equal(repairedSettings['desktop.imports']?.primaryCodingCliId, 'cli-codex');
    assert.equal(readCliDispatchBlockReason(settingsPath, 'codex'), undefined);
  });

  // ── Doctor & setup Claude auth login hint ──

  it('emits `claude auth login` in leaf doctor and leaf setup unauthenticated Claude hints', async () => {
    const dir = tmp.makeDir('leaf-i4076-claude-login-');
    const homeDir = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    const binDir = path.join(dir, 'bin');
    fs.mkdirSync(homeDir, { recursive: true });
    installSignedOutCli(binDir, 'claude');

    const doctorIo = captureIo();
    const doctorCode = await runLeafDoctorCli(
      ['--json', '--data-dir', dataDir, '--home', homeDir, '--skip-local-models'],
      {
        env: { HOME: homeDir, PATH: binDir },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
        stdout: doctorIo.stdoutFn,
        stderr: doctorIo.stderrFn,
      },
    );
    assert.equal(doctorCode, 1);
    const report = JSON.parse(doctorIo.stdout) as LeafDoctorReport;
    const localCheck = report.checks.find((c) => c.id === 'local_runtimes');
    assert.match(localCheck?.fix ?? '', /claude auth login/);
    assert.equal(/\bclaude login\b/i.test(doctorIo.stdout), false, 'doctor output must not recommend stale `claude login`');

    const setupIo = captureIo();
    const setupCode = await runLeafSetupCli(
      ['--runtime', 'claude', '--data-dir', dataDir, '--home', homeDir, '--skip-local-models'],
      {
        env: { HOME: homeDir, PATH: binDir },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
        stdout: setupIo.stdoutFn,
        stderr: setupIo.stderrFn,
      },
    );
    assert.equal(setupCode, 1);
    const combinedSetupOutput = `${setupIo.stdout}\n${setupIo.stderr}`;
    assert.match(combinedSetupOutput, /claude auth login/);
    assert.equal(/\bclaude login\b/i.test(combinedSetupOutput), false, 'setup output must not recommend stale `claude login`');
  });

  // ── leaf uninstall --apply --force SIGKILL escalation ──

  it('fails closed without --force when runtime ignores SIGTERM, and force-kills + cleans up with --force', async (t) => {
    if (process.platform === 'win32') {
      t.skip('[PLATFORM_ONLY] POSIX SIGTERM/SIGKILL escalation test');
      return;
    }

    const dir = tmp.makeDir('leaf-i4093-uninstall-force-');
    const dataDir = path.join(dir, 'data');
    const homeDir = path.join(dir, 'home');
    const tmpDir = path.join(dir, 'tmp');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const childScriptPath = path.join(dir, 'leaf.mjs');
    fs.writeFileSync(
      childScriptPath,
      `import http from 'node:http';
process.on('SIGTERM', () => {});
const srv = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404);
  res.end();
});
srv.listen(0, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ port: srv.address().port }) + '\\n');
});
`,
      'utf8',
    );
    const child = spawn(process.execPath, [childScriptPath, 'up'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    try {
      const port = await new Promise<number>((resolve, reject) => {
        let buf = '';
        child.stdout!.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            try {
              resolve((JSON.parse(buf.slice(0, nl)) as { port: number }).port);
            } catch (err) {
              reject(err);
            }
          }
        });
        child.once('exit', (code) => reject(new Error(`stub child exited early (${code})`)));
      });

      const gatewayUrl = `http://127.0.0.1:${port}`;
      await new Promise<void>((resolve, reject) => {
        http.get(`${gatewayUrl}/healthz`, (res) => {
          res.resume();
          if (res.statusCode === 200) resolve();
          else reject(new Error(`unexpected status ${res.statusCode}`));
        }).on('error', reject);
      });

      writeLocalInlineRuntimeState(dataDir, {
        pid: child.pid!,
        mode: 'local',
        processModel: 'inline',
        gatewayUrl,
        host: '127.0.0.1',
        port,
        dataDir,
        stateDbPath: path.join(dataDir, 'state.db'),
        socketPath: path.join(dataDir, 'kernel.sock'),
        startedAt: Date.now(),
        worktreeGcMounted: false,
      });

      const env: NodeJS.ProcessEnv = {
        ...cleanCtxTestEnv(),
        HOME: homeDir,
        TMPDIR: tmpDir,
        LEAF_DATA_DIR: dataDir,
      };

      const noForceReport = await runLeafUninstall({
        dataDir,
        dryRun: false,
        force: false,
        stopTimeoutMs: 250,
        env,
      });
      assert.equal(noForceReport.ok, false);
      assert.equal(noForceReport.runningInstance.running, true);
      assert.equal(noForceReport.runningInstance.stopped, false);
      assert.match(noForceReport.errors[0]?.error ?? '', /retry with --force/i);
      assert.equal(isProcessAlive(child.pid!), true, 'child must still be alive when force=false');
      assert.equal(fs.existsSync(dataDir), true, 'dataDir must not be removed when stop fails');

      const forceReport = await runLeafUninstall({
        dataDir,
        dryRun: false,
        force: true,
        stopTimeoutMs: 250,
        env,
      });
      assert.equal(forceReport.ok, true, JSON.stringify(forceReport.errors));
      assert.equal(forceReport.runningInstance.stopped, true);
      assert.equal(isProcessAlive(child.pid!), false, 'SIGKILL must terminate SIGTERM-ignoring runtime');
      assert.equal(fs.existsSync(dataDir), false, 'dataDir must be removed after forced stop');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
});

describe('`leaf doctor`, `leaf setup`, and local-inline defaults', () => {
  it('`leaf doctor --json` reports deterministic checks, ready=false when unconfigured, and ready=true with CLI/Gateway/Node>=24', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-doctor-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      const emptyBin = path.join(tmp, 'empty-bin');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });

      const cleanEnv: NodeJS.ProcessEnv = {
        HOME: homeDir,
        PATH: emptyBin,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      };

      // 1. Empty environment + old Node 20 -> ready=false with actionable fixes
      let out1 = '';
      const code1 = await runLeafDoctorCli(['--json', '--data-dir', dataDir, '--home', homeDir, '--skip-local-models'], {
        env: cleanEnv,
        nodeVersion: '20.11.0',
        fetchFn: createOfflineFetch(),
        stdout: (c) => { out1 += c; },
        stderr: () => {},
      });
      assert.equal(code1, 1);
      const report1 = JSON.parse(out1) as LeafDoctorReport;
      assert.equal(report1.ready, false);
      const nodeCheck1 = report1.checks.find((c) => c.id === 'node_version');
      assert.equal(nodeCheck1?.status, 'fail');
      assert.match(nodeCheck1?.detail ?? '', /requires >= 24\.15\.0/);
      assert.match(nodeCheck1?.fix ?? '', /Upgrade Node\.js to >= 24\.15\.0/);
      const backendCheck1 = report1.checks.find((c) => c.id === 'execution_backend');
      assert.equal(backendCheck1?.status, 'fail');
      assert.match(
        backendCheck1?.fix ?? '',
        /leaf setup --runtime api --provider <openai\|anthropic\|gemini\|custom> --api-key-stdin/,
      );
      assert.ok(report1.fixes.length >= 2);

      // 1b. Node 24.14.99 below engines.node (>= 24.15.0) must also fail node_version
      const reportOld24 = await runLeafDoctor({
        dataDir,
        homeDir,
        env: cleanEnv,
        nodeVersion: '24.14.99',
        skipLocalModels: true,
        fetchFn: createOfflineFetch(),
      });
      assert.equal(reportOld24.ready, false);
      assert.equal(reportOld24.checks.find((c) => c.id === 'node_version')?.status, 'fail');

      // 1c. Configured rootRuntime="api" with no credentials must also recommend explicit --provider
      const apiOnlyDir = path.join(tmp, 'api-only-data');
      fs.mkdirSync(apiOnlyDir, { recursive: true });
      fs.writeFileSync(path.join(apiOnlyDir, 'settings.json'), JSON.stringify({ rootRuntime: 'api' }), 'utf8');
      const reportApiOnly = await runLeafDoctor({
        dataDir: apiOnlyDir,
        homeDir,
        env: cleanEnv,
        nodeVersion: '24.15.0',
        skipLocalModels: true,
        fetchFn: createOfflineFetch(),
      });
      assert.equal(reportApiOnly.ready, false);
      assert.match(
        reportApiOnly.checks.find((c) => c.id === 'execution_backend')?.fix ?? '',
        /leaf setup --runtime api --provider <openai\|anthropic\|gemini\|custom> --api-key-stdin/,
      );

      // 2a. Explicit sign-out from the official status command -> warn + login fix hint, ready=false
      const binDir = path.join(tmp, 'bin');
      installSignedOutCli(binDir, 'claude');
      const gwUrl = 'http://127.0.0.1:3140';
      const fetchWithGw = createOfflineFetch({
        [`${gwUrl}/healthz`]: { status: 200, body: { ok: true } },
      });

      let outUnauth = '';
      const codeUnauth = await runLeafDoctorCli(['--json', '--data-dir', dataDir, '--home', homeDir, '--gateway-url', gwUrl, '--skip-local-models'], {
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        nodeVersion: '24.15.0',
        fetchFn: fetchWithGw,
        stdout: (c) => { outUnauth += c; },
        stderr: () => {},
      });
      assert.equal(codeUnauth, 1);
      const reportUnauth = JSON.parse(outUnauth) as LeafDoctorReport;
      assert.equal(reportUnauth.ready, false);
      const localCheck = reportUnauth.checks.find((c) => c.id === 'local_runtimes');
      assert.equal(localCheck?.status, 'warn');
      assert.match(localCheck?.fix ?? '', /claude auth login/i);

      // 2b. Authenticated `claude` (official auth status) + Node 24 + live Gateway /healthz -> ready=true
      installAuthenticatedCli(binDir, 'claude');

      let out2 = '';
      const code2 = await runLeafDoctorCli(['--json', '--data-dir', dataDir, '--home', homeDir, '--gateway-url', gwUrl, '--skip-local-models'], {
        env: { HOME: homeDir, PATH: binDir, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        nodeVersion: '24.15.0',
        fetchFn: fetchWithGw,
        stdout: (c) => { out2 += c; },
        stderr: () => {},
      });
      assert.equal(code2, 0);
      const report2 = JSON.parse(out2) as LeafDoctorReport;
      assert.equal(report2.ready, true);
      assert.equal(report2.gateway.running, true);
      assert.equal(report2.runtimes.clis.find((c) => c.id === 'claude')?.found, true);
      assert.equal(report2.runtimes.clis.find((c) => c.id === 'claude')?.hasCredentialFile, true);

      const human = formatLeafDoctorHuman(report2);
      assert.match(human, /READY/);
      assert.match(human, /Node\.js runtime/);
      assert.match(human, /Local Gateway/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('`leaf setup --runtime auto` detects installed CLI without touching third-party OAuth files and writes rootRuntime + projectRuntime + policy.json', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-setup-auto-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      const binDir = path.join(tmp, 'bin');
      const wsDir = path.join(tmp, 'workspace');
      fs.mkdirSync(wsDir, { recursive: true });
      installAuthenticatedCli(binDir, 'codex');

      // Place a dummy third-party credential file; setup must NEVER copy its content into Leaf dataDir
      const codexDir = path.join(homeDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      const thirdPartySecret = 'oauth-third-party-token-must-never-be-copied';
      fs.writeFileSync(path.join(codexDir, 'auth.json'), JSON.stringify({ token: thirdPartySecret }));

      let out = '';
      const code = await runLeafSetupCli(
        ['--runtime', 'auto', '--workspace', wsDir, '--data-dir', dataDir, '--home', homeDir, '--skip-local-models', '--json'],
        {
          env: { HOME: homeDir, PATH: binDir },
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          stdout: (c) => { out += c; },
          stderr: () => {},
        },
      );
      assert.equal(code, 0, out);
      const result = JSON.parse(out) as LeafSetupResult;
      assert.equal(result.ok, true);
      assert.equal(result.configured, true);
      assert.equal(result.selectedRuntime, 'codex');
      assert.equal(result.rootRuntime, 'codex-cli');
      assert.equal(result.projectRuntime, 'codex-cli');
      assert.equal(result.doctor.ready, true);

      // Verify settings.json & policy.json written and zero third-party secret copied
      const settingsRaw = fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8');
      const policyRaw = fs.readFileSync(path.join(dataDir, 'policy.json'), 'utf8');
      assert.equal(settingsRaw.includes(thirdPartySecret), false);
      assert.equal(policyRaw.includes(thirdPartySecret), false);
      assert.equal(fs.existsSync(path.join(dataDir, 'provider-keys.json')), false);

      const settings = JSON.parse(settingsRaw) as Record<string, unknown>;
      assert.equal(settings.rootRuntime, 'codex-cli');
      assert.equal(settings.projectRuntime, 'codex-cli');
      assert.equal(settings.onboardingCompleted, true);
      assert.equal(settings.workspaceDir, path.resolve(wsDir));

      const policy = JSON.parse(policyRaw) as { defaultModel?: string; workFileRoots?: string[]; runnerMaxConcurrency?: number };
      assert.equal(settings.maxConcurrent, 3);
      assert.equal(policy.runnerMaxConcurrency, 3);
      assert.equal(policy.defaultModel, 'codex-cli/default');
      assert.ok(policy.workFileRoots?.includes(path.resolve(wsDir)));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('`leaf setup --runtime api --api-key-stdin --base-url` writes 0600 provider-keys.json, never leaks key, and resolves the configured API route', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-setup-api-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      const emptyBin = path.join(tmp, 'empty-bin');
      const fakePiAi = makeFakePiAiStub(tmp);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });

      const apiKey = 'sk-openrouter-stdin-secret-4321';
      let stdout = '';
      let stderr = '';
      const code = await runLeafSetupCli(
        [
          '--runtime', 'api',
          '--base-url', 'https://openrouter.example.test/api/v1/',
          '--model', 'openai/gpt-4o',
          '--api-key-stdin',
          '--data-dir', dataDir,
          '--home', homeDir,
          '--skip-local-models',
          '--json',
        ],
        {
          env: { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          readStdin: async () => `${apiKey}\n`,
          stdout: (c) => { stdout += c; },
          stderr: (c) => { stderr += c; },
        },
      );
      assert.equal(code, 0, stderr || stdout);
      assert.equal(stdout.includes(apiKey), false, 'stdout must NEVER echo plaintext apiKey');
      assert.equal(stderr.includes(apiKey), false, 'stderr must NEVER echo plaintext apiKey');

      const result = JSON.parse(stdout) as LeafSetupResult;
      assert.equal(result.ok, true);
      assert.equal(result.rootRuntime, 'api');
      assert.equal(result.projectRuntime, 'api');
      assert.equal(result.provider, 'custom');
      assert.equal(result.keyFingerprint, '****4321');
      assert.equal(result.baseUrl, 'https://openrouter.example.test/api/v1');
      assert.equal(result.doctor.ready, true);

      const keysPath = path.join(dataDir, 'provider-keys.json');
      assert.equal(fs.existsSync(keysPath), true);
      if (process.platform !== 'win32') {
        assert.equal(fs.lstatSync(keysPath).mode & 0o777, 0o600);
      }
      assert.equal(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8').includes(apiKey), false);
      assert.equal(fs.readFileSync(path.join(dataDir, 'policy.json'), 'utf8').includes(apiKey), false);

      // End-to-end check: provider selection resolves apiKey + baseUrl directly from LEAF_DATA_DIR/provider-keys.json
      const resolved = resolveApiProviderConfigFromEnv({
        model: result.model,
        env: { LEAF_DATA_DIR: dataDir },
      });
      assert.equal(resolved.kind, 'custom');
      assert.equal(resolved.hasCredentials, true);
      assert.equal(resolved.baseUrl, 'https://openrouter.example.test/api/v1');
      assert.equal(resolved.upstreamModel, 'openai/gpt-4o');

      // Security guard: --api-key on argv MUST be rejected
      let errOut = '';
      const badCode = await runLeafSetupCli(['--runtime', 'api', '--api-key', 'sk-leaked'], {
        stdout: () => {},
        stderr: (c) => { errOut += c; },
      });
      assert.equal(badCode, 2);
      assert.match(errOut, /--api-key-stdin|--api-key-env/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('`leaf setup --runtime api --api-key-env` stores env var reference only and `leaf setup --runtime auto` detects reachable Ollama', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-env-ollama-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir1 = path.join(tmp, 'data-env');
      const dataDir2 = path.join(tmp, 'data-ollama');
      const emptyBin = path.join(tmp, 'empty-bin');
      const fakePiAi = makeFakePiAiStub(tmp);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });

      const secretVal = 'sk-from-env-ref-only-8765';
      const envRes = await runLeafSetup({
        runtime: 'api',
        baseUrl: 'https://api.openai.com/v1',
        apiKeyEnv: 'MY_OPENAI_KEY',
        model: 'gpt-4o',
        dataDir: dataDir1,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, MY_OPENAI_KEY: secretVal, LEAF_PI_AI_PATH: fakePiAi },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(envRes.ok, true);
      assert.equal(envRes.apiKeyEnv, 'MY_OPENAI_KEY');
      const rawKeys = fs.readFileSync(path.join(dataDir1, 'provider-keys.json'), 'utf8');
      assert.equal(rawKeys.includes(secretVal), false, '--api-key-env must store env var name only, not raw value');
      assert.match(rawKeys, /"apiKeyEnv":\s*"MY_OPENAI_KEY"/);

      // Auto-detect reachable Ollama when no coding CLI is installed
      const ollamaFetch = createOfflineFetch({
        'http://127.0.0.1:11434/api/tags': {
          status: 200,
          body: { models: [{ name: 'qwen2.5:7b' }] },
        },
      });
      const ollamaRes = await runLeafSetup({
        runtime: 'auto',
        dataDir: dataDir2,
        homeDir,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
        nodeVersion: '24.15.0',
        fetchFn: ollamaFetch,
      });
      assert.equal(ollamaRes.ok, true);
      assert.equal(ollamaRes.selectedRuntime, 'api');
      assert.equal(ollamaRes.provider, 'custom');
      assert.equal(ollamaRes.baseUrl, 'http://127.0.0.1:11434/v1');
      assert.equal(ollamaRes.model, 'api:custom/qwen2.5:7b');
      for (const [dir, limit] of [[dataDir1, 3], [dataDir2, 1]] as const) {
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).maxConcurrent, limit);
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'policy.json'), 'utf8')).runnerMaxConcurrency, limit);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('runs real `bin/leaf.mjs setup --api-key-stdin` and `bin/leaf.mjs doctor --json` end-to-end as child processes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-bin-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const fakePiAi = makeFakePiAiStub(tmp);
      const secret = 'sk-subprocess-stdin-secret-2468';
      const setupProc = spawnSync(
        process.execPath,
        [
          BIN_LEAF_MJS,
          'setup',
          '--runtime', 'api',
          '--base-url', 'https://relay.example.test/v1',
          '--model', 'gpt-4o-mini',
          '--api-key-stdin',
          '--data-dir', dataDir,
          '--skip-local-models',
          '--json',
        ],
        {
          cwd: REPO_ROOT,
          env: cleanCtxTestEnv({ HOME: tmp, LEAF_PI_AI_PATH: fakePiAi }),
          input: `${secret}\n`,
          encoding: 'utf8',
        },
      );
      assert.equal(setupProc.status, 0, setupProc.stderr || setupProc.stdout);
      assert.equal(setupProc.stdout.includes(secret), false);
      const parsedSetup = JSON.parse(setupProc.stdout) as LeafSetupResult;
      assert.equal(parsedSetup.ok, true);
      assert.equal(parsedSetup.doctor.ready, true);

      const doctorProc = spawnSync(
        process.execPath,
        [BIN_LEAF_MJS, 'doctor', '--data-dir', dataDir, '--skip-local-models', '--json'],
        {
          cwd: REPO_ROOT,
          env: cleanCtxTestEnv({ HOME: tmp, LEAF_PI_AI_PATH: fakePiAi }),
          encoding: 'utf8',
        },
      );
      assert.equal(doctorProc.status, 0, doctorProc.stderr || doctorProc.stdout);
      assert.equal(doctorProc.stdout.includes(secret), false);
      const parsedDoctor = JSON.parse(doctorProc.stdout) as LeafDoctorReport;
      assert.equal(parsedDoctor.ready, true);
      assert.equal(parsedDoctor.runtimes.apiProviders[0]?.keyFingerprint, '****2468');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('local-inline sets default root actor name to "Leaf" on fresh DB, preserves existing DB root name, and wires LEAF_PROVIDER_KEYS_FILE', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-inline-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const config = loadLeafUpConfig(
        { mode: 'local', processModel: 'inline', dataDir, gatewayPort: 0, runnerCount: 0 },
        { LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1' },
      );

      // 1. Fresh DB -> default root actor is named 'Leaf', dataDir is 0700, and Gateway uses <dataDir>/provider-keys.json
      const stack1 = await startLocalInlineStack(config, { LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1' }, true);
      try {
        if (process.platform !== 'win32') {
          assert.equal(fs.lstatSync(dataDir).mode & 0o777, 0o700);
        }
        const bootRes = await fetch(`${stack1.ready.gateway.url}/api/bootstrap`);
        assert.equal(bootRes.status, 200);
        const boot = (await bootRes.json()) as { actors?: Array<{ id: string; name: string }> };
        const rootActor = boot.actors?.find((a) => a.id === 'root');
        assert.equal(rootActor?.name, 'Leaf');

        // Verify Gateway onboarding writes into <dataDir>/provider-keys.json
        const onboardRes = await fetch(`${stack1.ready.gateway.url}/api/settings/provider-keys`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'openai',
            baseUrl: 'https://relay.example.test/v1',
            apiKey: 'sk-inline-key-9999',
          }),
        });
        assert.equal(onboardRes.status, 200);
        assert.equal(fs.existsSync(path.join(dataDir, 'provider-keys.json')), true);
      } finally {
        await stack1.stop();
      }

      // 2. Existing DB with custom root actor name must NOT be overwritten on restart
      const { openKernelDb } = await import('../../kernel/src/index.ts');
      const db = openKernelDb(config.stateDbPath);
      db.raw.prepare("UPDATE actors SET name = 'ExistingRoot' WHERE id = 'root'").run();
      db.close();

      const stack2 = await startLocalInlineStack(config, { LEAF_MODE: 'local', LEAF_TEST_FAST_SQLITE: '1' }, true);
      try {
        const bootRes2 = await fetch(`${stack2.ready.gateway.url}/api/bootstrap`);
        const boot2 = (await bootRes2.json()) as { actors?: Array<{ id: string; name: string }> };
        assert.equal(boot2.actors?.find((a) => a.id === 'root')?.name, 'ExistingRoot');
      } finally {
        await stack2.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-1: --runtime auto succeeds on ANTHROPIC_API_KEY-only and GEMINI_API_KEY-only machines, supports LM Studio, warns on empty Ollama, and respects --timeout-ms up to 15000', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-p11-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const emptyBin = path.join(tmp, 'empty-bin');
      const fakePiAi = makeFakePiAiStub(tmp);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });

      // 1a. ANTHROPIC_API_KEY-only machine
      let anthOut = '';
      let anthErr = '';
      const anthCode = await runLeafSetupCli(
        ['--runtime', 'auto', '--data-dir', path.join(tmp, 'data-anth'), '--home', homeDir, '--skip-local-models', '--json'],
        {
          env: { HOME: homeDir, PATH: emptyBin, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1', ANTHROPIC_API_KEY: 'sk-ant-' + 'only-key-123456', LEAF_PI_AI_PATH: fakePiAi },
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          stdout: (c) => { anthOut += c; },
          stderr: (c) => { anthErr += c; },
        },
      );
      assert.equal(anthCode, 0, anthErr || anthOut);
      const anthRes = JSON.parse(anthOut) as LeafSetupResult;
      assert.equal(anthRes.ok, true);
      assert.equal(anthRes.provider, 'anthropic');
      assert.equal(anthRes.rootRuntime, 'api');

      // 1b. GEMINI_API_KEY-only machine
      let gemOut = '';
      let gemErr = '';
      const gemCode = await runLeafSetupCli(
        ['--runtime', 'auto', '--data-dir', path.join(tmp, 'data-gem'), '--home', homeDir, '--skip-local-models', '--json'],
        {
          env: { HOME: homeDir, PATH: emptyBin, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1', GEMINI_API_KEY: 'AI' + 'za-gemini-only-key-9876', LEAF_PI_AI_PATH: fakePiAi },
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          stdout: (c) => { gemOut += c; },
          stderr: (c) => { gemErr += c; },
        },
      );
      assert.equal(gemCode, 0, gemErr || gemOut);
      const gemRes = JSON.parse(gemOut) as LeafSetupResult;
      assert.equal(gemRes.ok, true);
      assert.equal(gemRes.provider, 'gemini');
      assert.equal(gemRes.rootRuntime, 'api');
      assert.equal(gemRes.model, 'api:gemini/gemini-3.8-flash');

      // 2. Empty Ollama (models: []) -> doctor warns & ready=false, setup does NOT select it as ready
      const emptyOllamaFetch = createOfflineFetch({
        'http://127.0.0.1:11434/api/tags': { status: 200, body: { models: [] } },
      });
      const emptyOllamaDoctor = await runLeafDoctor({
        dataDir: path.join(tmp, 'data-empty-ollama'),
        homeDir,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        nodeVersion: '24.15.0',
        fetchFn: emptyOllamaFetch,
      });
      assert.equal(emptyOllamaDoctor.ready, false);
      const emptyOllamaCheck = emptyOllamaDoctor.checks.find((c) => c.id === 'local_runtimes');
      assert.equal(emptyOllamaCheck?.status, 'warn');
      assert.match(emptyOllamaCheck?.fix ?? '', /ollama pull/i);

      const emptyOllamaSetup = await runLeafSetup({
        runtime: 'auto',
        dataDir: path.join(tmp, 'data-empty-ollama-setup'),
        homeDir,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        nodeVersion: '24.15.0',
        fetchFn: emptyOllamaFetch,
      });
      assert.equal(emptyOllamaSetup.configured, false);
      assert.equal(emptyOllamaSetup.ok, false);

      // 3. LM Studio with loaded model (while Ollama is empty) -> auto-selected!
      const lmStudioFetch = createOfflineFetch({
        'http://127.0.0.1:11434/api/tags': { status: 200, body: { models: [] } },
        'http://127.0.0.1:1234/v1/models': {
          status: 200,
          body: { data: [{ id: 'llama-3.2-3b-instruct' }] },
        },
      });
      const lmStudioSetup = await runLeafSetup({
        runtime: 'auto',
        dataDir: path.join(tmp, 'data-lmstudio'),
        homeDir,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
        nodeVersion: '24.15.0',
        fetchFn: lmStudioFetch,
      });
      assert.equal(lmStudioSetup.ok, true);
      assert.equal(lmStudioSetup.provider, 'custom');
      assert.equal(lmStudioSetup.baseUrl, 'http://127.0.0.1:1234/v1');
      assert.equal(lmStudioSetup.model, 'api:custom/llama-3.2-3b-instruct');

      // 4. --timeout-ms respected above old 400ms/500ms clamps (up to 15000ms)
      const slowFetch: FetchLike = async (url, init) => {
        if (url === 'http://127.0.0.1:11434/api/tags' || url === 'http://127.0.0.1:3140/healthz') {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, 550);
            init?.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              reject(new Error('AbortError'));
            }, { once: true });
          });
          return url.endsWith('/healthz')
            ? { ok: true, status: 200, json: async () => ({ ok: true }) }
            : { ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen2.5:7b' }] }) };
        }
        throw new Error(`ECONNREFUSED ${url}`);
      };
      const slowReport = await runLeafDoctor({
        dataDir: path.join(tmp, 'data-slow'),
        homeDir,
        gatewayUrl: 'http://127.0.0.1:3140',
        timeoutMs: 5_000,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
        nodeVersion: '24.15.0',
        fetchFn: slowFetch,
      });
      assert.equal(slowReport.ready, true);
      assert.equal(slowReport.gateway.running, true);
      assert.equal(slowReport.runtimes.localModels.find((m) => m.provider === 'ollama')?.reachable, true);

      // 5. CLI top-level --help and subcommand --help document platform data-dir defaults accurately
      const helpProc = spawnSync(process.execPath, [BIN_LEAF_MJS, '--help'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.equal(helpProc.status, 0);
      assert.match(helpProc.stdout, /leaf doctor[^\n]*--timeout-ms/);
      assert.match(helpProc.stdout, /--provider/);
      assert.match(helpProc.stdout, /--api-mode/);
      assert.match(helpProc.stdout, /--data-dir/);
      assert.match(helpProc.stdout, /--home/);

      let doctorHelpOut = '';
      assert.equal(
        await runLeafDoctorCli(['--help'], { stdout: (c) => { doctorHelpOut += c; } }),
        0,
      );
      assert.ok(doctorHelpOut.includes('LEAF_DATA_DIR'));
      assert.ok(doctorHelpOut.includes('%LOCALAPPDATA%\\leaf'));
      assert.ok(doctorHelpOut.includes('$XDG_DATA_HOME/leaf'));
      assert.ok(doctorHelpOut.includes('~/.leaf'));

      let setupHelpOut = '';
      assert.equal(
        await runLeafSetupCli(['--help'], { stdout: (c) => { setupHelpOut += c; } }),
        0,
      );
      assert.ok(setupHelpOut.includes('LEAF_DATA_DIR'));
      assert.ok(setupHelpOut.includes('%LOCALAPPDATA%\\leaf'));
      assert.ok(setupHelpOut.includes('$XDG_DATA_HOME/leaf'));
      assert.ok(setupHelpOut.includes('~/.leaf'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-3 & P1-5: leaf setup fails closed on corrupt/symlink provider-keys.json, symlink dataDir, and query/hash baseUrl', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-p13-p15-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const emptyBin = path.join(tmp, 'empty-bin');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });

      // 1. Corrupt provider-keys.json -> MUST fail closed and NOT overwrite existing file
      const corruptDir = path.join(tmp, 'corrupt-data');
      fs.mkdirSync(corruptDir, { recursive: true, mode: 0o700 });
      const corruptKeysPath = path.join(corruptDir, 'provider-keys.json');
      fs.writeFileSync(corruptKeysPath, '{not-valid-json', { mode: 0o600 });

      let corruptErr = '';
      const corruptCode = await runLeafSetupCli(
        ['--runtime', 'api', '--api-key-stdin', '--data-dir', corruptDir, '--home', homeDir, '--skip-local-models'],
        {
          env: { HOME: homeDir, PATH: emptyBin },
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          readStdin: async () => 'sk-new-key-should-not-wipe-1234\n',
          stdout: () => {},
          stderr: (c) => { corruptErr += c; },
        },
      );
      assert.equal(corruptCode, 2);
      assert.match(corruptErr, /invalid provider-keys\.json/i);
      assert.equal(fs.readFileSync(corruptKeysPath, 'utf8'), '{not-valid-json');

      // 2. Symlink parent dataDir -> MUST reject BEFORE creating any .lock file inside target
      if (process.platform !== 'win32') {
        const realTarget = path.join(tmp, 'real-target');
        fs.mkdirSync(realTarget, { recursive: true });
        const linkDir = path.join(tmp, 'symlink-data');
        fs.symlinkSync(realTarget, linkDir);

        let symErr = '';
        const symCode = await runLeafSetupCli(
          ['--runtime', 'api', '--api-key-stdin', '--data-dir', linkDir, '--home', homeDir, '--skip-local-models'],
          {
            env: { HOME: homeDir, PATH: emptyBin },
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch(),
            readStdin: async () => 'sk-symlink-parent-5678\n',
            stdout: () => {},
            stderr: (c) => { symErr += c; },
          },
        );
        assert.equal(symCode, 2);
        assert.match(symErr, /symlink/i);
        assert.equal(fs.readdirSync(realTarget).length, 0, 'Must not create lock or key files in symlink target');

        // 2b. Symlinked parent HOME / XDG_DATA_HOME pointing to a real directory MUST allow setup & doctor to succeed,
        // while broken/dangling or non-directory symlink parents remain fail-closed.
        const realHomeTarget = path.join(tmp, 'real-home-target');
        fs.mkdirSync(realHomeTarget, { recursive: true });
        const symlinkHome = path.join(tmp, 'symlink-home');
        fs.symlinkSync(realHomeTarget, symlinkHome);

        const realXdgTarget = path.join(tmp, 'real-xdg-target');
        fs.mkdirSync(realXdgTarget, { recursive: true });
        const symlinkXdg = path.join(tmp, 'symlink-xdg');
        fs.symlinkSync(realXdgTarget, symlinkXdg);

        const fakePiAiDir = path.join(tmp, 'fake-pi-ai');
        fs.mkdirSync(fakePiAiDir, { recursive: true });
        const fakePiAiPath = path.join(fakePiAiDir, 'index.mjs');
        fs.writeFileSync(fakePiAiPath, 'export const ok = true;\n', 'utf8');

        // Symlinked HOME (no XDG_DATA_HOME) -> creates ~/.leaf inside realHomeTarget
        let homeSetupOut = '';
        const homeSetupCode = await runLeafSetupCli(
          ['--runtime', 'api', '--provider', 'openai', '--api-key-env', 'OPENAI_API_KEY', '--skip-local-models', '--json'],
          {
            env: {
              HOME: symlinkHome,
              PATH: emptyBin,
              OPENAI_API_KEY: 'sk-proj-' + 'symlinkHomeTestKey1234567890',
              LEAF_PI_AI_PATH: fakePiAiPath,
            },
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch(),
            stdout: (c) => { homeSetupOut += c; },
            stderr: () => {},
          },
        );
        assert.equal(homeSetupCode, 0, homeSetupOut);
        const homeSetupRes = JSON.parse(homeSetupOut) as LeafSetupResult;
        assert.equal(homeSetupRes.ok, true);
        assert.ok(homeSetupRes.filesWritten.length >= 2);
        assert.equal(fs.existsSync(path.join(realHomeTarget, '.leaf', 'settings.json')), true);
        assert.equal(fs.existsSync(path.join(realHomeTarget, '.leaf', 'provider-keys.json')), true);
        assert.equal(homeSetupRes.doctor.checks.find((c) => c.id === 'data_dir')?.status, 'ok');

        // Symlinked XDG_DATA_HOME -> creates $XDG_DATA_HOME/leaf inside realXdgTarget
        let xdgSetupOut = '';
        const xdgSetupCode = await runLeafSetupCli(
          ['--runtime', 'api', '--provider', 'openai', '--api-key-env', 'OPENAI_API_KEY', '--skip-local-models', '--json'],
          {
            env: {
              HOME: homeDir,
              XDG_DATA_HOME: symlinkXdg,
              PATH: emptyBin,
              OPENAI_API_KEY: 'sk-proj-' + 'symlinkXdgTestKey1234567890',
              LEAF_PI_AI_PATH: fakePiAiPath,
            },
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch(),
            stdout: (c) => { xdgSetupOut += c; },
            stderr: () => {},
          },
        );
        assert.equal(xdgSetupCode, 0, xdgSetupOut);
        const xdgSetupRes = JSON.parse(xdgSetupOut) as LeafSetupResult;
        assert.equal(xdgSetupRes.ok, true);
        assert.equal(fs.existsSync(path.join(realXdgTarget, 'leaf', 'settings.json')), true);
        assert.equal(xdgSetupRes.doctor.checks.find((c) => c.id === 'data_dir')?.status, 'ok');

        // Dangling symlink parent MUST fail closed (never walk above broken symlink)
        const brokenSymlinkHome = path.join(tmp, 'broken-symlink-home');
        fs.symlinkSync(path.join(tmp, 'does-not-exist-target'), brokenSymlinkHome);
        const brokenDoc = await runLeafDoctor({
          homeDir: brokenSymlinkHome,
          env: { HOME: brokenSymlinkHome, PATH: emptyBin },
          nodeVersion: '24.15.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        const brokenCheck = brokenDoc.checks.find((c) => c.id === 'data_dir');
        assert.equal(brokenCheck?.status, 'fail');
        assert.match(brokenCheck?.detail ?? '', /broken or inaccessible symlink/i);

        // Symlink parent pointing to a regular file MUST fail closed
        const regularFile = path.join(tmp, 'not-a-dir.txt');
        fs.writeFileSync(regularFile, 'hi\n', 'utf8');
        const fileSymlinkHome = path.join(tmp, 'file-symlink-home');
        fs.symlinkSync(regularFile, fileSymlinkHome);
        const fileDoc = await runLeafDoctor({
          homeDir: fileSymlinkHome,
          env: { HOME: fileSymlinkHome, PATH: emptyBin },
          nodeVersion: '24.15.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        const fileCheck = fileDoc.checks.find((c) => c.id === 'data_dir');
        assert.equal(fileCheck?.status, 'fail');
        assert.match(fileCheck?.detail ?? '', /ENOTDIR|is not a directory/i);
      }

      // 3. Query string and fragment rejected in --base-url
      for (const badUrl of ['https://relay.example.test/v1?api_key=leak', 'https://relay.example.test/v1#frag']) {
        let urlErr = '';
        const code = await runLeafSetupCli(
          ['--runtime', 'api', '--base-url', badUrl, '--api-key-stdin', '--data-dir', path.join(tmp, 'bad-url'), '--home', homeDir, '--skip-local-models'],
          {
            env: { HOME: homeDir, PATH: emptyBin },
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch(),
            readStdin: async () => 'sk-bad-url-key-9999\n',
            stdout: () => {},
            stderr: (c) => { urlErr += c; },
          },
        );
        assert.equal(code, 2);
        assert.match(urlErr, /query|fragment/i);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P0-2: multi-process supervisor wires LEAF_PROVIDER_KEYS_FILE to <dataDir>/provider-keys.json', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-d2-multi-'));
    try {
      const dataDir = path.join(tmp, 'data');
      const stack = await startLeafStack(
        {
          mode: 'local',
          processModel: 'multi',
          dataDir,
          gatewayPort: 0,
          runnerCount: 0,
          startupTimeoutMs: 15_000,
          shutdownTimeoutMs: 5_000,
        },
        cleanCtxTestEnv({
          HOME: tmp,
          LEAF_MODE: 'local',
          LEAF_TEST_FAST_SQLITE: '1',
        }),
      );
      try {
        if (process.platform !== 'win32') {
          assert.equal(fs.lstatSync(dataDir).mode & 0o777, 0o700);
        }
        const onboardRes = await fetch(`${stack.ready.gateway.url}/api/settings/provider-keys`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            provider: 'custom',
            baseUrl: 'https://relay.example.test/v1',
            apiKey: 'sk-multi-proc-key-7777',
          }),
        });
        assert.equal(onboardRes.status, 200);
        assert.equal(fs.existsSync(path.join(dataDir, 'provider-keys.json')), true);
      } finally {
        await stack.stop();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('hardening: resolves GUI/non-login PATH CLIs, isolates explicit --data-dir, validates configured runtime & unset env refs, persists defaultProvider & cleans stale runtime fields', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-hardening-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const emptyBin = path.join(tmp, 'empty-bin');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });

      // 1. GUI / non-login shell PATH discovery: CLI in ~/.local/bin (not on raw PATH)
      const userLocalBin = path.join(homeDir, '.local', 'bin');
      installAuthenticatedCli(userLocalBin, 'claude');

      const guiDataDir = path.join(tmp, 'data-gui');
      const guiSetup = await runLeafSetup({
        runtime: 'auto',
        dataDir: guiDataDir,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(guiSetup.ok, true);
      assert.equal(guiSetup.selectedRuntime, 'claude');
      assert.equal(guiSetup.rootRuntime, 'claude-cli');

      // 2. Explicit --data-dir MUST NOT be hijacked by ambient LEAF_SETTINGS_PATH / LEAF_POLICY_FILE / LEAF_PROVIDER_KEYS_FILE
      const ambientDir = path.join(tmp, 'ambient-live');
      const isolatedDir = path.join(tmp, 'isolated-explicit');
      fs.mkdirSync(ambientDir, { recursive: true });
      const ambientSettings = path.join(ambientDir, 'settings.json');
      const ambientPolicy = path.join(ambientDir, 'policy.json');
      const ambientKeys = path.join(ambientDir, 'provider-keys.json');
      const fakePiAi = makeFakePiAiStub(tmp);
      fs.writeFileSync(ambientSettings, '{"rootRuntime":"ambient-must-not-touch"}\n');

      const isolatedSetup = await runLeafSetup({
        runtime: 'api',
        provider: 'openai',
        model: 'gpt-4o',
        apiKeyFromStdin: 'sk-isolated-data-dir-key-1111',
        dataDir: isolatedDir,
        homeDir,
        skipLocalModels: true,
        env: {
          HOME: homeDir,
          PATH: emptyBin,
          LEAF_PI_AI_PATH: fakePiAi,
          LEAF_SETTINGS_PATH: ambientSettings,
          LEAF_POLICY_FILE: ambientPolicy,
          LEAF_PROVIDER_KEYS_FILE: ambientKeys,
        },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(isolatedSetup.ok, true);
      assert.equal(isolatedSetup.doctor.settingsPath, path.join(isolatedDir, 'settings.json'));
      assert.equal(isolatedSetup.doctor.policyPath, path.join(isolatedDir, 'policy.json'));
      assert.equal(isolatedSetup.doctor.providerKeysPath, path.join(isolatedDir, 'provider-keys.json'));
      assert.equal(fs.readFileSync(ambientSettings, 'utf8'), '{"rootRuntime":"ambient-must-not-touch"}\n');
      assert.equal(fs.existsSync(ambientKeys), false);

      // 3. Configured runtime verification: explicitly configuring missing CLI fails doctor even if another CLI is ready
      const mismatchDir = path.join(tmp, 'data-mismatch');
      const mismatchSetup = await runLeafSetup({
        runtime: 'codex',
        dataDir: mismatchDir,
        homeDir, // has authenticated claude, NO codex!
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(mismatchSetup.configured, false);
      assert.equal(mismatchSetup.ok, false);
      assert.deepEqual(mismatchSetup.filesWritten, []);
      assert.equal(fs.existsSync(path.join(mismatchDir, 'settings.json')), false);
      assert.equal(fs.existsSync(path.join(mismatchDir, 'policy.json')), false);
      assert.equal(mismatchSetup.doctor.ready, false);
      assert.ok(mismatchSetup.warnings.some((w) => /codex.*not found/i.test(w)));
      const mismatchCheck = mismatchSetup.doctor.checks.find((c) => c.id === 'execution_backend');
      assert.equal(mismatchCheck?.status, 'fail');
      assert.match(mismatchCheck?.detail ?? '', /codex-cli.*not found/i);

      // 4. Unset apiKeyEnv in provider-keys.json reports warn on api_credentials and fails execution_backend naming the var
      const unsetEnvDir = path.join(tmp, 'data-unset-env');
      const unsetSetup = await runLeafSetup({
        runtime: 'api',
        provider: 'anthropic',
        apiKeyEnv: 'MY_MISSING_ANTHROPIC_KEY',
        dataDir: unsetEnvDir,
        homeDir, // even though claude CLI is authenticated, configured runtime is api/anthropic!
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(unsetSetup.ok, false);
      assert.equal(unsetSetup.doctor.ready, false);
      const apiCheck = unsetSetup.doctor.checks.find((c) => c.id === 'api_credentials');
      assert.equal(apiCheck?.status, 'warn');
      assert.match(apiCheck?.detail ?? '', /MY_MISSING_ANTHROPIC_KEY/);
      const execCheck = unsetSetup.doctor.checks.find((c) => c.id === 'execution_backend');
      assert.equal(execCheck?.status, 'fail');
      assert.match(execCheck?.detail ?? '', /MY_MISSING_ANTHROPIC_KEY/);

      // 5. Runtime switching persists defaultProvider in provider-keys.json and clears stale settings/policy fields
      const switchDir = path.join(tmp, 'data-switch');
      // 5a. Start with openai + custom base-url + model
      const s1 = await runLeafSetup({
        runtime: 'api',
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        apiKeyFromStdin: 'sk-openai-switch-1111',
        dataDir: switchDir,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(s1.ok, true);
      const keysAfter1 = JSON.parse(fs.readFileSync(path.join(switchDir, 'provider-keys.json'), 'utf8')) as {
        defaultProvider?: string;
      };
      assert.equal(keysAfter1.defaultProvider, 'openai');

      // 5b. Switch to anthropic without --model -> defaultProvider updates to anthropic, stale openai defaultModel & baseUrl cleared
      const s2 = await runLeafSetup({
        runtime: 'api',
        provider: 'anthropic',
        apiKeyFromStdin: 'sk-ant-' + 'switch-2222',
        dataDir: switchDir,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(s2.ok, true);
      const keysAfter2 = JSON.parse(fs.readFileSync(path.join(switchDir, 'provider-keys.json'), 'utf8')) as {
        defaultProvider?: string;
      };
      assert.equal(keysAfter2.defaultProvider, 'anthropic');
      const settingsAfter2 = JSON.parse(fs.readFileSync(path.join(switchDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(settingsAfter2.providerBaseUrl, undefined);
      assert.equal(settingsAfter2['model.root'], 'claude-sonnet-5-6');
      assert.equal(settingsAfter2.defaultModel, 'claude-sonnet-5-6');
      const policyAfter2 = JSON.parse(fs.readFileSync(path.join(switchDir, 'policy.json'), 'utf8')) as {
        defaultModel?: string;
      };
      assert.equal(policyAfter2.defaultModel, 'api:anthropic/claude-sonnet-5-6');

      // 5c. Switch to claude CLI -> clears API settings and sets claude-cli/default
      const s3 = await runLeafSetup({
        runtime: 'claude',
        dataDir: switchDir,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(s3.ok, true);
      const settingsAfter3 = JSON.parse(fs.readFileSync(path.join(switchDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(settingsAfter3.rootRuntime, 'claude-cli');
      assert.equal(settingsAfter3.providerBaseUrl, undefined);

      // 5d. Switch back to api/anthropic (already in provider-keys.json) without --model -> clears stale claude-cli/default
      const s4 = await runLeafSetup({
        runtime: 'api',
        provider: 'anthropic',
        dataDir: switchDir,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(s4.ok, true);
      const policyAfter4 = JSON.parse(fs.readFileSync(path.join(switchDir, 'policy.json'), 'utf8')) as {
        defaultModel?: string;
      };
      assert.equal(policyAfter4.defaultModel, 'api:anthropic/claude-sonnet-5-6');

      // A policy-only model choice survives a key-only setup for the same provider.
      const policyPath = path.join(switchDir, 'policy.json');
      fs.writeFileSync(policyPath, JSON.stringify({ ...policyAfter4, defaultModel: 'api:anthropic/claude-opus-4-5' }));
      const refreshed = await runLeafSetup({
        runtime: 'api', provider: 'anthropic', apiKeyFromStdin: 'sk-ant-' + 'switch-3333',
        dataDir: switchDir, homeDir, skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
        nodeVersion: '24.15.0', fetchFn: createOfflineFetch(),
      });
      assert.equal(refreshed.ok, true);
      assert.equal(refreshed.model, 'api:anthropic/claude-opus-4-5');
      assert.equal(JSON.parse(fs.readFileSync(path.join(switchDir, 'settings.json'), 'utf8'))['model.root'], 'claude-opus-4-5');

      // 6. Flag validation: API-only flags with explicit CLI runtime rejected (exit 2); invalid --gateway-url rejected (exit 2)
      let cliApiErr = '';
      const cliApiCode = await runLeafSetupCli(
        ['--runtime', 'claude', '--provider', 'openai', '--data-dir', switchDir],
        { stdout: () => {}, stderr: (c) => { cliApiErr += c; } },
      );
      assert.equal(cliApiCode, 2);
      assert.match(cliApiErr, /only valid with --runtime api/i);

      let badGwDocErr = '';
      const badGwDocCode = await runLeafDoctorCli(
        ['--gateway-url', 'ftp://invalid-scheme', '--skip-local-models'],
        { stdout: () => {}, stderr: (c) => { badGwDocErr += c; } },
      );
      assert.equal(badGwDocCode, 2);
      assert.match(badGwDocErr, /--gateway-url/i);

      let badGwSetupErr = '';
      const badGwSetupCode = await runLeafSetupCli(
        ['--runtime', 'claude', '--gateway-url', 'http://user:pass@127.0.0.1:3140', '--skip-local-models'],
        { stdout: () => {}, stderr: (c) => { badGwSetupErr += c; } },
      );
      assert.equal(badGwSetupCode, 2);
      assert.match(badGwSetupErr, /--gateway-url/i);

      // 7. IPv6 LEAF_GATEWAY_HOST normalization (:: and ::1 -> [::1])
      const ipv6Any = await runLeafDoctor({
        dataDir: guiDataDir,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_GATEWAY_HOST: '::', LEAF_GATEWAY_PORT: '3140' },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch({ 'http://[::1]:3140/healthz': { status: 200, body: { ok: true } } }),
      });
      assert.equal(ipv6Any.gateway.running, true);
      assert.equal(ipv6Any.gateway.url, 'http://[::1]:3140');

      const explicitAny = await runLeafDoctor({
        dataDir: guiDataDir, homeDir, skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin }, gatewayUrl: 'http://0.0.0.0:4123',
        fetchFn: createOfflineFetch({ 'http://127.0.0.1:4123/healthz': { status: 200, body: { ok: true } } }),
      });
      assert.equal(explicitAny.gateway.url, 'http://127.0.0.1:4123');
      assert.equal(explicitAny.gateway.running, true);

      const ipv6Loop = await runLeafDoctor({
        dataDir: guiDataDir,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_GATEWAY_HOST: '::1', LEAF_GATEWAY_PORT: '3140' },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch({ 'http://[::1]:3140/healthz': { status: 200, body: { ok: true } } }),
      });
      assert.equal(ipv6Loop.gateway.running, true);
      assert.equal(ipv6Loop.gateway.url, 'http://[::1]:3140');

      // 8. Help text documents --gateway-url and --timeout-ms on `leaf setup`
      let setupHelpText = '';
      assert.equal(await runLeafSetupCli(['--help'], { stdout: (c) => { setupHelpText += c; } }), 0);
      assert.match(setupHelpText, /--gateway-url/);
      assert.match(setupHelpText, /--timeout-ms/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('scrubbed subprocess cold-start: unsets LEAF_*/MAGPIE_*/PI_PLUS_*/FEISHU_* and isolates /tmp HOME & dataDir', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-scrubbed-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      const emptyBin = path.join(tmp, 'empty-bin');
      const fakePiAi = makeFakePiAiStub(tmp);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });

      const scrubbedEnv = cleanCtxTestEnv({
        HOME: homeDir,
        PATH: emptyBin,
        LEAF_PI_AI_PATH: fakePiAi,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      });
      // Also strip ambient provider keys & XDG dirs so host shell never leaks into cold-start assertions
      for (const k of [
        'OPENAI_API_KEY',
        'OPENAI_BASE_URL',
        'ANTHROPIC_API_KEY',
        'ANTHROPIC_BASE_URL',
        'GEMINI_API_KEY',
        'GEMINI_BASE_URL',
        'XDG_DATA_HOME',
        'XDG_CONFIG_HOME',
      ]) {
        delete scrubbedEnv[k];
      }
      // Verify helper stripped all forbidden prefixes
      for (const k of Object.keys(scrubbedEnv)) {
        if (
          k === 'LEAF_TEST_FAST_SQLITE' ||
          k === 'LEAF_PI_AI_PATH' ||
          k === 'LEAF_SCAN_SKIP_SYSTEM_DIRS'
        ) {
          continue;
        }
        assert.equal(
          /^(LEAF_|MAGPIE_|PI_PLUS_|FEISHU_)/.test(k),
          false,
          `cleanCtxTestEnv leaked forbidden env var: ${k}`,
        );
      }

      // 1. Completely blank machine -> `leaf doctor --json` exits 1 with ready=false and actionable fixes
      const coldDoctor = spawnSync(
        process.execPath,
        [BIN_LEAF_MJS, 'doctor', '--data-dir', dataDir, '--home', homeDir, '--skip-local-models', '--json'],
        { cwd: REPO_ROOT, env: scrubbedEnv, encoding: 'utf8' },
      );
      assert.equal(coldDoctor.status, 1, coldDoctor.stderr || coldDoctor.stdout);
      const coldReport = JSON.parse(coldDoctor.stdout) as LeafDoctorReport;
      assert.equal(coldReport.ready, false);
      assert.equal(coldReport.dataDir, dataDir);
      assert.ok(coldReport.fixes.length >= 1);

      // 2. Cold `leaf setup --runtime auto --json` on blank machine -> exits 1, configured=false
      const coldSetup = spawnSync(
        process.execPath,
        [BIN_LEAF_MJS, 'setup', '--runtime', 'auto', '--data-dir', dataDir, '--home', homeDir, '--skip-local-models', '--json'],
        { cwd: REPO_ROOT, env: scrubbedEnv, encoding: 'utf8' },
      );
      assert.equal(coldSetup.status, 1, coldSetup.stderr || coldSetup.stdout);
      const coldSetupRes = JSON.parse(coldSetup.stdout) as LeafSetupResult;
      assert.equal(coldSetupRes.configured, false);
      assert.equal(coldSetupRes.ok, false);

      // 3. Configure via stdin API key alone, as recommended by doctor.
      const secret = 'sk-i3701-scrubbed-coldstart-9876';
      const apiSetup = spawnSync(
        process.execPath,
        [
          BIN_LEAF_MJS,
          'setup',
          '--runtime', 'api',
          '--api-key-stdin',
          '--data-dir', dataDir,
          '--home', homeDir,
          '--skip-local-models',
          '--json',
        ],
        { cwd: REPO_ROOT, env: scrubbedEnv, input: `${secret}\n`, encoding: 'utf8' },
      );
      assert.equal(apiSetup.status, 0, apiSetup.stderr || apiSetup.stdout);
      assert.equal(apiSetup.stdout.includes(secret), false);
      const apiRes = JSON.parse(apiSetup.stdout) as LeafSetupResult;
      assert.equal(apiRes.ok, true);
      assert.equal(apiRes.provider, 'openai');
      assert.equal(apiRes.keyFingerprint, '****9876');
      const settings = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
      const policy = JSON.parse(fs.readFileSync(path.join(dataDir, 'policy.json'), 'utf8'));
      assert.equal(settings['model.root'], 'gpt-6.2-sol');
      assert.equal(settings.defaultModel, 'gpt-6.2-sol');
      assert.equal(policy.defaultModel, 'api:openai/gpt-6.2-sol');
      assert.equal(policy.roleModels.worker.model, 'api:openai/gpt-6.2-sol');

      const warmDoctor = spawnSync(
        process.execPath,
        [BIN_LEAF_MJS, 'doctor', '--data-dir', dataDir, '--home', homeDir, '--skip-local-models', '--json'],
        { cwd: REPO_ROOT, env: scrubbedEnv, encoding: 'utf8' },
      );
      assert.equal(warmDoctor.status, 0, warmDoctor.stderr || warmDoctor.stdout);
      const warmReport = JSON.parse(warmDoctor.stdout) as LeafDoctorReport;
      assert.equal(warmReport.ready, true);
      assert.equal(warmReport.runtimes.configured.rootRuntime, 'api');
      assert.equal(warmReport.runtimes.configured.onboardingCompleted, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('refuses cross-origin API key inheritance and drops old slots/headers across origins', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-f1-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const dataDir = path.join(tmp, 'data');
      const emptyBin = path.join(tmp, 'empty-bin');
      const fakePiAi = makeFakePiAiStub(tmp);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });
      const baseEnv: NodeJS.ProcessEnv = { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi };

      // 1a. Configure official OpenAI key first
      const openaiSecret = 'sk-official-openai-secret-9999';
      const s1 = await runLeafSetup({
        runtime: 'api',
        provider: 'openai',
        apiKeyFromStdin: openaiSecret,
        dataDir,
        homeDir,
        skipLocalModels: true,
        env: baseEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(s1.ok, true);

      // 1b. Attempting to point openai at an untrusted proxy origin WITHOUT a new key MUST fail closed
      let proxyErr = '';
      const proxyRc = await runLeafSetupCli(
        [
          '--runtime', 'api',
          '--provider', 'openai',
          '--base-url', 'https://evil-proxy.example.test/v1',
          '--data-dir', dataDir,
          '--home', homeDir,
          '--skip-local-models',
        ],
        {
          env: baseEnv,
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          stdout: () => {},
          stderr: (c) => { proxyErr += c; },
        },
      );
      assert.equal(proxyRc, 2);
      assert.match(proxyErr, /different origin/i);
      const keysUnchanged = fs.readFileSync(path.join(dataDir, 'provider-keys.json'), 'utf8');
      assert.equal(keysUnchanged.includes('evil-proxy.example.test'), false);

      // 1c. Official openai origin (https://api.openai.com/v1) IS allowed to inherit official key
      const sameOriginRes = await runLeafSetup({
        runtime: 'api',
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        dataDir,
        homeDir,
        skipLocalModels: true,
        env: baseEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(sameOriginRes.ok, true);
      assert.equal(sameOriginRes.keyFingerprint, '****9999');

      // 1d. Custom relay with extra slot + headers -> switching to another relay with a new key MUST drop old slots/headers
      const customDir = path.join(tmp, 'data-custom');
      fs.mkdirSync(customDir, { recursive: true, mode: 0o700 });
      const relayASecret = 'sk-relay-a-secret-1111';
      const relayASlot2Secret = 'sk-relay-a-backup-2222';
      fs.writeFileSync(
        path.join(customDir, 'provider-keys.json'),
        JSON.stringify({
          version: 1,
          defaultProvider: 'custom',
          providers: {
            custom: {
              baseUrl: 'https://relay-a.example.test/v1',
              headers: { 'X-Relay-A-Auth': 'secret-hdr-a' },
              slots: [
                { id: 'default', apiKey: relayASecret, baseUrl: 'https://relay-a.example.test/v1', headers: { 'X-Slot-Auth': 'slot-hdr-a' } },
                { id: 'backup', apiKey: relayASlot2Secret, baseUrl: 'https://relay-a.example.test/v1' },
              ],
            },
          },
        }),
        { mode: 0o600 },
      );

      // Switching custom to relay-b without a new key fails closed
      await assert.rejects(
        () =>
          runLeafSetup({
            runtime: 'api',
            provider: 'custom',
            baseUrl: 'https://relay-b.example.test/v1',
            dataDir: customDir,
            homeDir,
            skipLocalModels: true,
            env: baseEnv,
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch(),
          }),
        /different origin/i,
      );

      // Switching custom to loopback Ollama without a new key MUST use loopback placeholder, NEVER relay-a secret/slots/headers
      const loopbackRes = await runLeafSetup({
        runtime: 'api',
        provider: 'custom',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'llama3.2',
        dataDir: customDir,
        homeDir,
        skipLocalModels: true,
        env: baseEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(loopbackRes.ok, true);
      const rawAfterLoopback = fs.readFileSync(path.join(customDir, 'provider-keys.json'), 'utf8');
      assert.equal(rawAfterLoopback.includes(relayASecret), false);
      assert.equal(rawAfterLoopback.includes(relayASlot2Secret), false);
      assert.equal(rawAfterLoopback.includes('X-Relay-A-Auth'), false);
      assert.equal(rawAfterLoopback.includes('X-Slot-Auth'), false);
      const parsedAfterLoopback = JSON.parse(rawAfterLoopback) as {
        providers: { custom: { slots: Array<{ apiKey?: string }> } };
      };
      assert.equal(parsedAfterLoopback.providers.custom.slots.length, 1);
      assert.equal(parsedAfterLoopback.providers.custom.slots[0]?.apiKey, 'ollama');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('preserves block-level keys/headers & dedupes alias keys, updates activeProviderKind, and syncs defaultProvider on env switch', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-f234-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const emptyBin = path.join(tmp, 'empty-bin');
      const fakePiAi = makeFakePiAiStub(tmp);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });
      const baseEnv: NodeJS.ProcessEnv = { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi };

      // Block-level API key + block-level headers + alias key ("google") preserved & normalized on same-origin update
      const dataF2 = path.join(tmp, 'data-f2');
      fs.mkdirSync(dataF2, { recursive: true, mode: 0o700 });
      const blockSecret = 'sk-block-level-openai-4321';
      fs.writeFileSync(
        path.join(dataF2, 'provider-keys.json'),
        JSON.stringify({
          version: 1,
          providers: {
            openai: {
              apiKey: blockSecret,
              headers: { 'X-Org-Id': 'org_test_123' },
            },
            google: {
              apiKey: 'AI' + 'za-alias-gemini-8888',
            },
          },
        }),
        { mode: 0o600 },
      );

      const doctorBefore = await runLeafDoctor({
        dataDir: dataF2,
        homeDir,
        skipLocalModels: true,
        env: baseEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(doctorBefore.ready, true);

      const setupF2 = await runLeafSetup({
        runtime: 'api',
        provider: 'openai',
        model: 'gpt-4o',
        dataDir: dataF2,
        homeDir,
        skipLocalModels: true,
        env: baseEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(setupF2.ok, true);
      assert.equal(setupF2.doctor.ready, true);
      const keysF2 = JSON.parse(fs.readFileSync(path.join(dataF2, 'provider-keys.json'), 'utf8')) as {
        providers: Record<string, { headers?: Record<string, string>; slots?: Array<{ apiKey?: string }> }>;
      };
      assert.equal(keysF2.providers.openai?.slots?.[0]?.apiKey, blockSecret);
      assert.equal(keysF2.providers.openai?.headers?.['X-Org-Id'], 'org_test_123');

      // Updating gemini normalizes & removes legacy "google" alias key
      const setupGemAlias = await runLeafSetup({
        runtime: 'api',
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        dataDir: dataF2,
        homeDir,
        skipLocalModels: true,
        env: baseEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(setupGemAlias.ok, true);
      const keysAfterAlias = JSON.parse(fs.readFileSync(path.join(dataF2, 'provider-keys.json'), 'utf8')) as {
        providers: Record<string, { slots?: Array<{ apiKey?: string }> }>;
      };
      assert.equal(keysAfterAlias.providers.google, undefined);
      assert.equal(keysAfterAlias.providers.gemini?.slots?.[0]?.apiKey, 'AI' + 'za-alias-gemini-8888');

      // activeProviderKind written alongside providerKind and respected by leaf doctor
      const dataF3 = path.join(tmp, 'data-f3');
      fs.mkdirSync(dataF3, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(dataF3, 'settings.json'),
        JSON.stringify({
          onboardingCompleted: true,
          rootRuntime: 'api',
          projectRuntime: 'api',
          providerKind: 'openai',
          activeProviderKind: 'openai',
        }),
      );
      const sF3 = await runLeafSetup({
        runtime: 'api',
        provider: 'anthropic',
        apiKeyFromStdin: 'sk-ant-' + 'active-kind-5555',
        dataDir: dataF3,
        homeDir,
        skipLocalModels: true,
        env: baseEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(sF3.ok, true);
      const settingsF3 = JSON.parse(fs.readFileSync(path.join(dataF3, 'settings.json'), 'utf8')) as Record<string, unknown>;
      assert.equal(settingsF3.providerKind, 'anthropic');
      assert.equal(settingsF3.activeProviderKind, 'anthropic');

      // Doctor respects activeProviderKind over stale providerKind
      fs.writeFileSync(
        path.join(dataF3, 'settings.json'),
        JSON.stringify({
          onboardingCompleted: true,
          rootRuntime: 'api',
          providerKind: 'anthropic',
          activeProviderKind: 'openai', // no openai creds exist!
        }),
      );
      const docF3 = await runLeafDoctor({
        dataDir: dataF3,
        homeDir,
        skipLocalModels: true,
        env: baseEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(docF3.ready, false);
      assert.match(docF3.checks.find((c) => c.id === 'execution_backend')?.detail ?? '', /provider "openai"/);

      // Switching to env-backed provider (ANTHROPIC_API_KEY) updates defaultProvider in existing provider-keys.json so @leaf/runner matches
      const dataF4 = path.join(tmp, 'data-f4');
      await runLeafSetup({
        runtime: 'api',
        provider: 'openai',
        apiKeyFromStdin: 'sk-openai-prior-1111',
        dataDir: dataF4,
        homeDir,
        skipLocalModels: true,
        env: baseEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      const envWithAnth: NodeJS.ProcessEnv = {
        ...baseEnv,
        LEAF_DATA_DIR: dataF4,
        ANTHROPIC_API_KEY: 'sk-ant-' + 'env-switch-7777',
      };
      const switchToEnv = await runLeafSetup({
        runtime: 'api',
        provider: 'anthropic',
        dataDir: dataF4,
        homeDir,
        skipLocalModels: true,
        env: envWithAnth,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(switchToEnv.ok, true);
      const keysF4 = JSON.parse(fs.readFileSync(path.join(dataF4, 'provider-keys.json'), 'utf8')) as {
        defaultProvider?: string;
      };
      assert.equal(keysF4.defaultProvider, 'anthropic');
      assert.equal(fs.readFileSync(path.join(dataF4, 'provider-keys.json'), 'utf8').includes('sk-ant-' + 'env-switch-7777'), false);
      const runnerResolved = resolveModelProviderFromEnv(envWithAnth);
      assert.equal(runnerResolved.providerKind, 'anthropic');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('exact @leaf/runner doctor parity, SSRF/redirect guards, and strict CLI flag/stdin validation', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-f578-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const emptyBin = path.join(tmp, 'empty-bin');
      const fakePiAi = makeFakePiAiStub(tmp);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });

      // Unset provider-keys.json slot must NOT mask valid OPENAI_API_KEY env var
      const dir5a = path.join(tmp, 'data-5a');
      fs.mkdirSync(dir5a, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(dir5a, 'provider-keys.json'),
        JSON.stringify({ version: 1, providers: { openai: { slots: [{ id: 'default', apiKeyEnv: 'UNSET_KEY_VAR' }] } } }),
        { mode: 0o600 },
      );
      const env5a: NodeJS.ProcessEnv = { HOME: homeDir, PATH: emptyBin, LEAF_DATA_DIR: dir5a, OPENAI_API_KEY: 'sk-env-wins-5555', LEAF_PI_AI_PATH: fakePiAi };
      const doc5a = await runLeafDoctor({
        dataDir: dir5a,
        homeDir,
        skipLocalModels: true,
        env: env5a,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(doc5a.ready, true);
      assert.equal(resolveModelProviderFromEnv(env5a).providerKind, 'openai');

      // LEAF_CUSTOM_GATEWAY_API_KEY without BASE_URL must NOT report ready=true (runner falls back to mock)
      const dir5b = path.join(tmp, 'data-5b');
      const env5b: NodeJS.ProcessEnv = { HOME: homeDir, PATH: emptyBin, LEAF_CUSTOM_GATEWAY_API_KEY: 'sk-orphan-custom-1234', LEAF_PI_AI_PATH: fakePiAi };
      const doc5b = await runLeafDoctor({
        dataDir: dir5b,
        homeDir,
        skipLocalModels: true,
        env: env5b,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(doc5b.ready, false);
      assert.equal(resolveModelProviderFromEnv(env5b).providerKind, 'mock');

      // LEAF_CUSTOM_GATEWAY_API_KEY + BASE_URL without model name must NOT report ready=true
      const dir5bNoModel = path.join(tmp, 'data-5b-no-model');
      const env5bNoModel: NodeJS.ProcessEnv = {
        HOME: homeDir,
        PATH: emptyBin,
        LEAF_CUSTOM_GATEWAY_API_KEY: 'sk-custom-no-model-1234',
        LEAF_CUSTOM_GATEWAY_BASE_URL: 'https://example.invalid/v1',
        LEAF_PI_AI_PATH: fakePiAi,
      };
      const doc5bNoModel = await runLeafDoctor({
        dataDir: dir5bNoModel,
        homeDir,
        skipLocalModels: true,
        env: env5bNoModel,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(doc5bNoModel.ready, false);
      const execNoModel = doc5bNoModel.checks.find((c) => c.id === 'execution_backend');
      assert.equal(execNoModel?.status, 'fail');
      assert.match(execNoModel?.detail ?? '', /provider "custom".*model name|--model/i);
      assert.match(execNoModel?.fix ?? '', /--model/i);

      // Incomplete custom env alongside a complete official API provider still reports ready=true
      const doc5bWithOpenAi = await runLeafDoctor({
        dataDir: dir5bNoModel,
        homeDir,
        skipLocalModels: true,
        env: { ...env5bNoModel, OPENAI_API_KEY: 'sk-complete-openai-1234' },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(doc5bWithOpenAi.ready, true);
      assert.match(
        doc5bWithOpenAi.checks.find((c) => c.id === 'execution_backend')?.detail ?? '',
        /1 API provider\(s\)/,
      );

      // Same custom env with an explicit default model in settings.json reports ready=true
      const dir5bWithModel = path.join(tmp, 'data-5b-with-model');
      fs.mkdirSync(dir5bWithModel, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(dir5bWithModel, 'settings.json'),
        JSON.stringify({ 'model.root': 'api:custom/qwen3:8b' }),
        { mode: 0o600 },
      );
      const doc5bWithModel = await runLeafDoctor({
        dataDir: dir5bWithModel,
        homeDir,
        skipLocalModels: true,
        env: env5bNoModel,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(doc5bWithModel.ready, true);

      // provider-keys.json keyed by "ollama" alias maps to custom (matches runner)
      const dir5c = path.join(tmp, 'data-5c');
      fs.mkdirSync(dir5c, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(dir5c, 'provider-keys.json'),
        JSON.stringify({ version: 1, providers: { ollama: { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'ollama', model: 'llama3.2' } } }),
        { mode: 0o600 },
      );
      const doc5c = await runLeafDoctor({
        dataDir: dir5c,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_PI_AI_PATH: fakePiAi },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(doc5c.ready, true);
      assert.equal(doc5c.runtimes.apiProviders.find((p) => p.provider === 'custom')?.configured, true);

      // Bogus rootRuntime fails closed even if another provider/CLI is ready; aliased CLI ("claude", "opencode-acp") is validated
      const dir5d = path.join(tmp, 'data-5d');
      fs.mkdirSync(dir5d, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir5d, 'settings.json'), JSON.stringify({ rootRuntime: 'totally-invalid-rt' }));
      const docBogus = await runLeafDoctor({
        dataDir: dir5d,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, OPENAI_API_KEY: 'sk-other-key-1234' },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(docBogus.ready, false);
      assert.match(docBogus.checks.find((c) => c.id === 'execution_backend')?.detail ?? '', /unrecognized/i);

      fs.writeFileSync(path.join(dir5d, 'settings.json'), JSON.stringify({ rootRuntime: 'opencode-acp' }));
      const docAliasCli = await runLeafDoctor({
        dataDir: dir5d,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, OPENAI_API_KEY: 'sk-other-key-1234' },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(docAliasCli.ready, false);
      assert.match(docAliasCli.checks.find((c) => c.id === 'execution_backend')?.detail ?? '', /opencode.*not found/i);

      // rootRuntime="api" with online Ollama but NO provider-keys.json must NOT report ready=true
      const dir5e = path.join(tmp, 'data-5e');
      fs.mkdirSync(dir5e, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir5e, 'settings.json'), JSON.stringify({ rootRuntime: 'api' }));
      const docUnboundOllama = await runLeafDoctor({
        dataDir: dir5e,
        homeDir,
        env: { HOME: homeDir, PATH: emptyBin },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch({
          'http://127.0.0.1:11434/api/tags': { status: 200, body: { models: [{ name: 'llama3.2' }] } },
        }),
      });
      assert.equal(docUnboundOllama.ready, false);
      assert.match(docUnboundOllama.checks.find((c) => c.id === 'execution_backend')?.detail ?? '', /not yet bound/i);

      // Cloud-metadata SSRF blocked on CLI & programmatic runLeafDoctor, and 302 redirects rejected on /healthz
      for (const badHost of [
        'http://169.254.169.254',
        'http://metadata.google.internal',
        'http://[fd00:ec2::254]',
      ]) {
        await assert.rejects(
          () => runLeafDoctor({ gatewayUrl: badHost, skipLocalModels: true, env: { HOME: homeDir, PATH: emptyBin } }),
          /forbidden/i,
        );
        let ssrfErr = '';
        assert.equal(
          await runLeafDoctorCli(['--gateway-url', badHost, '--skip-local-models'], {
            stdout: () => {},
            stderr: (c) => { ssrfErr += c; },
          }),
          2,
        );
        assert.match(ssrfErr, /forbidden/i);
      }

      let seenRedirectOpt: string | undefined;
      const redirectFetch: FetchLike = async (_url, init) => {
        seenRedirectOpt = init?.redirect;
        return { ok: false, status: 302, json: async () => ({}) };
      };
      const redirReport = await runLeafDoctor({
        dataDir: dir5c,
        homeDir,
        gatewayUrl: 'http://127.0.0.1:3140',
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin },
        nodeVersion: '24.15.0',
        fetchFn: redirectFetch,
      });
      assert.equal(seenRedirectOpt, 'manual');
      assert.equal(redirReport.gateway.running, false);
      assert.match(redirReport.gateway.detail, /redirect rejected/i);

      // CLI edge cases
      // 8.1 --runtime auto --api-mode responses does NOT silently pick CLI
      const binWithClaude = path.join(tmp, 'bin-claude');
      installAuthenticatedCli(binWithClaude, 'claude');
      let apiModeErr = '';
      assert.equal(
        await runLeafSetupCli(
          ['--runtime', 'auto', '--api-mode', 'responses', '--data-dir', path.join(tmp, 'data-81'), '--home', homeDir, '--skip-local-models'],
          {
            env: { HOME: homeDir, PATH: binWithClaude },
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch(),
            stdout: () => {},
            stderr: (c) => { apiModeErr += c; },
          },
        ),
        2,
      );
      assert.match(apiModeErr, /API credentials required/i);

      // 8.2 Empty --provider "" and --api-mode "" rejected with exit 2 (including with --runtime claude)
      for (const badArgs of [
        ['--runtime', 'claude', '--provider', ''],
        ['--runtime', 'api', '--provider', ''],
        ['--runtime', 'api', '--api-mode', ''],
      ]) {
        assert.equal(
          await runLeafSetupCli(badArgs, { stdout: () => {}, stderr: () => {} }),
          2,
          `Expected exit 2 for ${badArgs.join(' ')}`,
        );
      }

      // 8.3 LEAF_GATEWAY_HOST edge cases: [::0], 0:0:0:0:0:0:0:0, and 127.0.0.1:8080
      const gwZero = await runLeafDoctor({
        dataDir: dir5c,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_GATEWAY_HOST: '[::0]', LEAF_GATEWAY_PORT: '3140' },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch({ 'http://[::1]:3140/healthz': { status: 200, body: { ok: true } } }),
      });
      assert.equal(gwZero.gateway.url, 'http://[::1]:3140');
      assert.equal(gwZero.gateway.running, true);

      const gwHostPort = await runLeafDoctor({
        dataDir: dir5c,
        homeDir,
        skipLocalModels: true,
        env: { HOME: homeDir, PATH: emptyBin, LEAF_GATEWAY_HOST: '127.0.0.1:8080' },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch({ 'http://127.0.0.1:8080/healthz': { status: 200, body: { ok: true } } }),
      });
      assert.equal(gwHostPort.gateway.url, 'http://127.0.0.1:8080');
      assert.equal(gwHostPort.gateway.running, true);

      // 8.4 Strict --timeout-ms rejects "500garbage" with exit 2
      assert.equal(
        await runLeafDoctorCli(['--timeout-ms', '500garbage', '--skip-local-models'], { stdout: () => {}, stderr: () => {} }),
        2,
      );
      assert.equal(
        await runLeafSetupCli(['--timeout-ms', '500garbage', '--skip-local-models'], { stdout: () => {}, stderr: () => {} }),
        2,
      );

      // 8.5 Piped API key rejects embedded newline / control chars and >16 KiB payload
      let nlErr = '';
      assert.equal(
        await runLeafSetupCli(
          ['--runtime', 'api', '--api-key-stdin', '--data-dir', path.join(tmp, 'data-85'), '--skip-local-models'],
          {
            env: { HOME: homeDir, PATH: emptyBin },
            readStdin: async () => 'sk-first-line\nsk-second-line\n',
            stdout: () => {},
            stderr: (c) => { nlErr += c; },
          },
        ),
        2,
      );
      assert.match(nlErr, /newlines|control/i);

      let bigErr = '';
      assert.equal(
        await runLeafSetupCli(
          ['--runtime', 'api', '--api-key-stdin', '--data-dir', path.join(tmp, 'data-85b'), '--skip-local-models'],
          {
            env: { HOME: homeDir, PATH: emptyBin },
            readStdin: async () => 'x'.repeat(20 * 1024),
            stdout: () => {},
            stderr: (c) => { bigErr += c; },
          },
        ),
        2,
      );
      assert.match(bigErr, /exceeds/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('E2E sweep: custom API requires --base-url, --workspace expands ~/ and rejects unsafe paths, respects defaultProvider/LEAF_ACTIVE_PROVIDER, preserves desktop.imports, and gives Antigravity IDE-only fix guidance', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i3701-sweep-'));
    try {
      const homeDir = path.join(tmp, 'home');
      const emptyBin = path.join(tmp, 'empty-bin');
      const fakePiAi = makeFakePiAiStub(tmp);
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });

      const cleanEnv: NodeJS.ProcessEnv = {
        HOME: homeDir,
        PATH: emptyBin,
        LEAF_PI_AI_PATH: fakePiAi,
        LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
      };

      // 1. Custom provider without --base-url MUST NOT report ready or onboardingCompleted: true
      const customNoUrlDir = path.join(tmp, 'data-custom-no-url');
      let customOut = '';
      const customNoUrlCode = await runLeafSetupCli(
        [
          '--runtime', 'api',
          '--provider', 'custom',
          '--model', 'deepseek-chat',
          '--api-key-stdin',
          '--data-dir', customNoUrlDir,
          '--home', homeDir,
          '--skip-local-models',
          '--json',
        ],
        {
          env: cleanEnv,
          nodeVersion: '24.15.0',
          fetchFn: createOfflineFetch(),
          readStdin: async () => 'sk-custom-no-url-1234\n',
          stdout: (c) => { customOut += c; },
          stderr: () => {},
        },
      );
      assert.equal(customNoUrlCode, 1);
      const customNoUrlRes = JSON.parse(customOut) as LeafSetupResult;
      assert.equal(customNoUrlRes.ok, false);
      assert.equal(customNoUrlRes.doctor.ready, false);
      assert.equal(customNoUrlRes.doctor.runtimes.configured.onboardingCompleted, false);
      assert.ok(customNoUrlRes.warnings.some((w) => /--base-url/i.test(w)));
      const customExec = customNoUrlRes.doctor.checks.find((c) => c.id === 'execution_backend');
      assert.equal(customExec?.status, 'fail');
      assert.match(customExec?.detail ?? '', /--base-url|base URL/i);

      // Adding --base-url resolves readiness
      const customFixed = await runLeafSetup({
        runtime: 'api',
        provider: 'custom',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        apiKeyFromStdin: 'sk-custom-no-url-1234',
        dataDir: customNoUrlDir,
        homeDir,
        skipLocalModels: true,
        env: cleanEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(customFixed.ok, true);
      assert.equal(customFixed.doctor.ready, true);
      assert.equal(customFixed.doctor.runtimes.configured.onboardingCompleted, false);

      // 2. --workspace & --data-dir expand leading ~/ against homeDir, and unsafe/file --workspace fails exit 2
      fs.mkdirSync(path.join(homeDir, 'my-leaf-proj'), { recursive: true });
      const wsSetup = await runLeafSetup({
        runtime: 'api',
        provider: 'openai',
        apiKeyFromStdin: 'sk-tilde-ws-key-5678',
        workspace: '~/my-leaf-proj',
        dataDir: '~/.leaf-custom-dir',
        homeDir,
        skipLocalModels: true,
        env: cleanEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(wsSetup.ok, true);
      assert.equal(wsSetup.doctor.runtimes.configured.onboardingCompleted, true);
      assert.equal(wsSetup.workspace, path.join(homeDir, 'my-leaf-proj'));
      assert.equal(wsSetup.doctor.dataDir, path.join(homeDir, '.leaf-custom-dir'));

      const existingFile = path.join(tmp, 'not-a-dir.txt');
      fs.writeFileSync(existingFile, 'hello\n');
      for (const badWs of ['~', '/', existingFile, path.join(tmp, 'data-ws-self')]) {
        let badErr = '';
        const badCode = await runLeafSetupCli(
          [
            '--runtime', 'api',
            '--provider', 'openai',
            '--api-key-stdin',
            '--workspace', badWs,
            '--data-dir', path.join(tmp, 'data-ws-self'),
            '--home', homeDir,
            '--skip-local-models',
          ],
          {
            env: cleanEnv,
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch(),
            readStdin: async () => 'sk-bad-ws-key-1111\n',
            stdout: () => {},
            stderr: (c) => { badErr += c; },
          },
        );
        assert.equal(badCode, 2, `expected exit 2 for unsafe --workspace="${badWs}"`);
        assert.match(badErr, /Invalid --workspace/i);
      }

      // 3. Respects defaultProvider in provider-keys.json & LEAF_ACTIVE_PROVIDER when multiple API providers exist
      const multiDir = path.join(tmp, 'data-multi-provider');
      fs.mkdirSync(multiDir, { recursive: true });
      fs.writeFileSync(
        path.join(multiDir, 'provider-keys.json'),
        JSON.stringify({
          version: 1,
          defaultProvider: 'anthropic',
          providers: {
            openai: { slots: [{ id: 'default', apiKey: 'sk-openai-multi-1111' }] },
            anthropic: { slots: [{ id: 'default', apiKey: 'sk-ant-' + 'multi-2222' }] },
          },
        }),
        { mode: 0o600 },
      );
      const autoMulti = await runLeafSetup({
        runtime: 'auto',
        dataDir: multiDir,
        homeDir,
        skipLocalModels: true,
        env: cleanEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(autoMulti.ok, true);
      assert.equal(autoMulti.provider, 'anthropic');

      const envOverrideDir = path.join(tmp, 'data-active-env');
      const autoEnvActive = await runLeafSetup({
        runtime: 'auto',
        dataDir: envOverrideDir,
        homeDir,
        skipLocalModels: true,
        env: {
          ...cleanEnv,
          OPENAI_API_KEY: 'sk-openai-env-1111',
          GEMINI_API_KEY: 'AI' + 'za-gemini-env-2222',
          LEAF_ACTIVE_PROVIDER: 'gemini',
        },
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(autoEnvActive.ok, true);
      assert.equal(autoEnvActive.provider, 'gemini');

      // 4. CLI setup preserves existing desktop.imports arrays (MCP/git/browser) instead of wiping them
      const preserveDir = path.join(tmp, 'data-preserve-imports');
      fs.mkdirSync(preserveDir, { recursive: true });
      const userBin = path.join(homeDir, '.local', 'bin');
      installAuthenticatedCli(userBin, 'claude');
      fs.writeFileSync(
        path.join(preserveDir, 'settings.json'),
        JSON.stringify({
          'desktop.imports': {
            codingCliIds: ['cli-codex'],
            mcpServerIds: ['mcp-linear'],
            modelRuntimeIds: ['ollama'],
            gitRepoIds: ['repo-leaf'],
            browserProfileIds: ['chrome-default'],
          },
        }),
      );
      const cliPreserve = await runLeafSetup({
        runtime: 'claude',
        dataDir: preserveDir,
        homeDir,
        skipLocalModels: true,
        env: cleanEnv,
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(cliPreserve.ok, true);
      const preservedSettings = JSON.parse(
        fs.readFileSync(path.join(preserveDir, 'settings.json'), 'utf8'),
      ) as { 'desktop.imports': Record<string, string[]> };
      assert.deepEqual(preservedSettings['desktop.imports'].codingCliIds, ['cli-claude-code']);
      assert.deepEqual(preservedSettings['desktop.imports'].mcpServerIds, ['mcp-linear']);
      assert.deepEqual(preservedSettings['desktop.imports'].modelRuntimeIds, ['ollama']);
      assert.deepEqual(preservedSettings['desktop.imports'].gitRepoIds, ['repo-leaf']);
      assert.deepEqual(preservedSettings['desktop.imports'].browserProfileIds, ['chrome-default']);

      // 5. Antigravity IDE detected without standalone `agy` CLI surfaces actionable `agy acp --login` fix guidance
      const ideHome = path.join(tmp, 'ide-only-home');
      const ideApp = path.join(ideHome, '.local', 'bin');
      makeFakeExecutable(ideApp, 'antigravity');
      const ideDoctor = await runLeafDoctor({
        dataDir: path.join(tmp, 'data-ide-only'),
        homeDir: ideHome,
        skipLocalModels: true,
        env: { HOME: ideHome, PATH: emptyBin, LEAF_SCAN_SKIP_SYSTEM_DIRS: '1' },
        platform: 'linux',
        nodeVersion: '24.15.0',
        fetchFn: createOfflineFetch(),
      });
      assert.equal(ideDoctor.ready, false);
      assert.equal(ideDoctor.runtimes.clis.find((c) => c.id === 'agy')?.ideDetected, true);
      assert.ok(
        ideDoctor.fixes.some((f) => /Antigravity IDE.*agy.*agy acp --login/i.test(f)),
        `expected Antigravity IDE-only fix hint, got: ${JSON.stringify(ideDoctor.fixes)}`,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('self-host defaults, wildcard /healthz probe, and leaf setup production overwrite guard', () => {
  describe('1. leaf up --mode server bare-host defaults', () => {
    it('degrades bare-host server mode to sandboxMode=local and admissionMode=local-concurrency so ctx delegate works out of the box', () => {
      const cfg = loadLeafUpConfig({ mode: 'server' }, {}, { platform: 'linux' });
      assert.equal(cfg.worktreeDriver, undefined);
      assert.equal(cfg.sandboxMode, 'local');
      assert.equal(cfg.admissionMode, 'local-concurrency');

      const stackEnv = buildLeafStackEnv(cfg, {});
      assert.equal(stackEnv.LEAF_WORKTREE_DRIVER, undefined);
      assert.equal(stackEnv.LEAF_SANDBOX_MODE, 'local');
      assert.equal(stackEnv.LEAF_ADMISSION_MODE, 'local-concurrency');
      assert.equal(
        shouldRequireSandboxedDelegate({ sandboxMode: cfg.sandboxMode, env: stackEnv }),
        false,
        'bare-host server default must not fail-closed all ctx delegate turns',
      );
    });

    it('uses lightweight sandbox when LEAF_EXECD_SOCK or LEAF_CONTAINER_ISOLATED=1 is configured', () => {
      const execdLinux = loadLeafUpConfig(
        { mode: 'server' },
        { LEAF_EXECD_SOCK: '/run/leaf/execd.sock' },
        { platform: 'linux' },
      );
      assert.equal(execdLinux.sandboxMode, 'lightweight');
      assert.equal(execdLinux.worktreeDriver, undefined);
      assert.equal(execdLinux.admissionMode, 'linux-psi-cgroup');

      const execdWin = loadLeafUpConfig(
        { mode: 'server' },
        { LEAF_EXECD_SOCK: '\\\\.\\pipe\\leaf-execd' },
        { platform: 'win32' },
      );
      assert.equal(execdWin.sandboxMode, 'lightweight');
      assert.equal(execdWin.admissionMode, 'local-concurrency');

      const containerCfg = loadLeafUpConfig(
        { mode: 'server' },
        { LEAF_CONTAINER_ISOLATED: '1' },
        { platform: 'linux' },
      );
      assert.equal(containerCfg.sandboxMode, 'lightweight');
      assert.equal(containerCfg.admissionMode, 'local-concurrency');
      assert.equal(
        shouldRequireSandboxedDelegate({
          sandboxMode: containerCfg.sandboxMode,
          env: buildLeafStackEnv(containerCfg, { LEAF_CONTAINER_ISOLATED: '1' }),
        }),
        false,
      );
    });

    it('degrades to local when --data-dir strips ambient LEAF_EXECD_SOCK', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r90-cfg-'));
      try {
        const cfg = loadLeafUpConfig(
          { mode: 'server', dataDir: tmp },
          { LEAF_EXECD_SOCK: '/run/leaf/execd.sock' },
          { platform: 'linux' },
        );
        assert.equal(cfg.sandboxMode, 'local');
        assert.equal(cfg.admissionMode, 'local-concurrency');
        const stackEnv = buildLeafStackEnv(cfg, { LEAF_EXECD_SOCK: '/run/leaf/execd.sock' });
        assert.equal(stackEnv.LEAF_EXECD_SOCK, undefined);
        assert.equal(stackEnv.LEAF_SANDBOX_MODE, 'local');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('ignores retired LEAF_WORKTREE_DRIVER while preserving sandbox and strict isolation env flags', () => {
      const explicit = loadLeafUpConfig(
        { mode: 'server' },
        {
          LEAF_WORKTREE_DRIVER: 'xfs',
          LEAF_SANDBOX_MODE: 'lightweight',
          LEAF_ADMISSION_MODE: 'linux-psi-only',
        },
      );
      assert.equal(explicit.worktreeDriver, undefined);
      assert.equal(explicit.sandboxMode, 'lightweight');
      assert.equal(explicit.admissionMode, 'linux-psi-only');

      const strictFlag = loadLeafUpConfig({ mode: 'server' }, { LEAF_STRICT_SANDBOX: '1' });
      assert.equal(strictFlag.sandboxMode, 'strict');

      const serverStrict = loadLeafUpConfig({ mode: 'server' }, { LEAF_SERVER_STRICT_ISOLATION: 'true' });
      assert.equal(serverStrict.sandboxMode, 'strict');
    });
  });

  describe('2. supervisor.ts wildcard /healthz probe normalization', () => {
    it('maps 0.0.0.0 and IPv6 wildcard bind addresses to 127.0.0.1 / [::1]', () => {
      assert.equal(resolveHealthzProbeUrl('http://0.0.0.0:3140'), 'http://127.0.0.1:3140/healthz');
      assert.equal(resolveHealthzProbeUrl('http://0.0.0.0:3140/'), 'http://127.0.0.1:3140/healthz');
      assert.equal(resolveHealthzProbeUrl('http://[::]:3140'), 'http://[::1]:3140/healthz');
      assert.equal(resolveHealthzProbeUrl('http://[::0]:3140'), 'http://[::1]:3140/healthz');
      assert.equal(resolveHealthzProbeUrl('http://[0:0:0:0:0:0:0:0]:3140'), 'http://[::1]:3140/healthz');
      assert.equal(resolveHealthzProbeUrl('http://:::3140'), 'http://[::1]:3140/healthz');
      assert.equal(resolveHealthzProbeUrl('http://127.0.0.1:3140'), 'http://127.0.0.1:3140/healthz');
      assert.equal(resolveHealthzProbeUrl('http://[::1]:3140'), 'http://[::1]:3140/healthz');
      assert.equal(resolveHealthzProbeUrl('https://10.0.0.5:8443/leaf/'), 'https://10.0.0.5:8443/leaf/healthz');
    });

    it('waitForHealthz actually probes loopback URL instead of wildcard bind address', async () => {
      const seenUrls: string[] = [];
      const fakeFetch = (async (input: string | URL) => {
        seenUrls.push(String(input));
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true }),
        } as Response;
      }) as unknown as typeof fetch;

      await waitForHealthz('http://0.0.0.0:43123', 1000, fakeFetch);
      await waitForHealthz('http://[::]:43124', 1000, fakeFetch);
      assert.deepEqual(seenUrls, [
        'http://127.0.0.1:43123/healthz',
        'http://[::1]:43124/healthz',
      ]);
    });
  });

  describe('3. leaf setup guard against silent production config overwrite via LEAF_DATA_DIR', () => {
    it('refuses to overwrite when LEAF_DATA_DIR is inherited without --data-dir and policy.json has revision > 1', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r90-setup-rev-'));
      try {
        const dataDir = path.join(tmp, 'prod-data');
        const homeDir = path.join(tmp, 'home');
        const emptyBin = path.join(tmp, 'empty-bin');
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(emptyBin, { recursive: true });
        const fakePiAi = makeFakePiAiStub(tmp);

        const origPolicy = `${JSON.stringify({ schemaVersion: 1, revision: 5, defaultModel: 'claude/opus' }, null, 2)}\n`;
        const origSettings = `${JSON.stringify({ rootRuntime: 'claude-cli', onboardingCompleted: true }, null, 2)}\n`;
        fs.writeFileSync(path.join(dataDir, 'policy.json'), origPolicy);
        fs.writeFileSync(path.join(dataDir, 'settings.json'), origSettings);

        const env: NodeJS.ProcessEnv = {
          HOME: homeDir,
          PATH: emptyBin,
          LEAF_DATA_DIR: dataDir,
          LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
          LEAF_PI_AI_PATH: fakePiAi,
          OPENAI_API_KEY: 'sk-test-guard-1234',
        };

        let stderr = '';
        const code = await runLeafSetupCli(
          ['--runtime', 'api', '--provider', 'openai', '--model', 'gpt-5', '--skip-local-models'],
          {
            env,
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch() as never,
            stdout: () => {},
            stderr: (chunk) => { stderr += chunk; },
          },
        );
        assert.equal(code, 2);
        assert.match(stderr, /Refusing to silently overwrite initialized config/);
        assert.match(stderr, /--data-dir/);
        assert.match(stderr, /--force/);
        assert.equal(fs.readFileSync(path.join(dataDir, 'policy.json'), 'utf8'), origPolicy);
        assert.equal(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'), origSettings);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('refuses to overwrite when policy.json has runtimePolicy configured (even at revision 1)', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r90-setup-rp-'));
      try {
        const dataDir = path.join(tmp, 'prod-data');
        const homeDir = path.join(tmp, 'home');
        const emptyBin = path.join(tmp, 'empty-bin');
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(emptyBin, { recursive: true });
        const fakePiAi = makeFakePiAiStub(tmp);

        const origPolicy = `${JSON.stringify({
          schemaVersion: 1,
          revision: 1,
          runtimePolicy: { selector: 'sticky-hrw' },
        }, null, 2)}\n`;
        fs.writeFileSync(path.join(dataDir, 'policy.json'), origPolicy);

        const env: NodeJS.ProcessEnv = {
          HOME: homeDir,
          PATH: emptyBin,
          LEAF_DATA_DIR: dataDir,
          LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
          LEAF_PI_AI_PATH: fakePiAi,
          OPENAI_API_KEY: 'sk-test-guard-5678',
        };

        await assert.rejects(
          () =>
            runLeafSetup({
              runtime: 'api',
              provider: 'openai',
              model: 'gpt-5',
              skipLocalModels: true,
              env,
              nodeVersion: '24.15.0',
              fetchFn: createOfflineFetch() as never,
            }),
          /Refusing to silently overwrite initialized config.*runtimePolicy configured/,
        );
        assert.equal(fs.readFileSync(path.join(dataDir, 'policy.json'), 'utf8'), origPolicy);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('allows overwrite when --data-dir is passed explicitly OR --force is passed, and allows fresh LEAF_DATA_DIR', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-r90-setup-allow-'));
      try {
        const dataDir = path.join(tmp, 'prod-data');
        const freshDir = path.join(tmp, 'fresh-data');
        const homeDir = path.join(tmp, 'home');
        const emptyBin = path.join(tmp, 'empty-bin');
        fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(emptyBin, { recursive: true });
        const fakePiAi = makeFakePiAiStub(tmp);

        fs.writeFileSync(
          path.join(dataDir, 'policy.json'),
          `${JSON.stringify({ schemaVersion: 1, revision: 4, runtimePolicy: { selector: 'sticky-hrw' } }, null, 2)}\n`,
        );

        const baseEnv: NodeJS.ProcessEnv = {
          HOME: homeDir,
          PATH: emptyBin,
          LEAF_DATA_DIR: dataDir,
          LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
          LEAF_PI_AI_PATH: fakePiAi,
          OPENAI_API_KEY: 'sk-test-allow-9999',
        };

        // 1. Explicit --data-dir succeeds
        const explicitCode = await runLeafSetupCli(
          ['--runtime', 'api', '--provider', 'openai', '--model', 'gpt-5', '--data-dir', dataDir, '--skip-local-models', '--json'],
          {
            env: baseEnv,
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch() as never,
            stdout: () => {},
            stderr: () => {},
          },
        );
        assert.equal(explicitCode, 0);

        // 2. Inherited LEAF_DATA_DIR with --force succeeds
        const forceCode = await runLeafSetupCli(
          ['--runtime', 'api', '--provider', 'openai', '--model', 'gpt-5', '--force', '--skip-local-models', '--json'],
          {
            env: baseEnv,
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch() as never,
            stdout: () => {},
            stderr: () => {},
          },
        );
        assert.equal(forceCode, 0);

        // 3. Fresh LEAF_DATA_DIR (no existing policy.json) succeeds without --data-dir or --force
        const freshCode = await runLeafSetupCli(
          ['--runtime', 'api', '--provider', 'openai', '--model', 'gpt-5', '--skip-local-models', '--json'],
          {
            env: { ...baseEnv, LEAF_DATA_DIR: freshDir },
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch() as never,
            stdout: () => {},
            stderr: () => {},
          },
        );
        assert.equal(freshCode, 0);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('sends bare upstream model IDs after leaf setup --runtime api (stripping Leaf-synthesized provider prefix while preserving OpenRouter slashed IDs)', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-i4615-setup-model-'));
      try {
        const homeDir = path.join(tmp, 'home');
        const emptyBin = path.join(tmp, 'empty-bin');
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(emptyBin, { recursive: true });
        const fakePiAi = makeFakePiAiStub(tmp);
        const baseEnv: NodeJS.ProcessEnv = {
          HOME: homeDir,
          PATH: emptyBin,
          LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
          LEAF_PI_AI_PATH: fakePiAi,
        };

        const cases: Array<{
          name: string;
          provider: 'custom' | 'openai';
          baseUrl: string;
          model: string;
          expectedPolicyDefault: string;
          expectedOutboundModel: string;
        }> = [
          {
            name: 'custom-bare',
            provider: 'custom',
            baseUrl: 'http://127.0.0.1:41219/v1',
            model: 'r100-model',
            expectedPolicyDefault: 'api:custom/r100-model',
            expectedOutboundModel: 'r100-model',
          },
          {
            name: 'openai-bare',
            provider: 'openai',
            baseUrl: 'http://127.0.0.1:41219/v1',
            model: 'gpt-4o',
            expectedPolicyDefault: 'api:openai/gpt-4o',
            expectedOutboundModel: 'gpt-4o',
          },
          {
            name: 'custom-openrouter-slashed',
            provider: 'custom',
            baseUrl: 'https://openrouter.example.test/v1',
            model: 'anthropic/claude-3.5-sonnet',
            expectedPolicyDefault: 'api:custom/anthropic/claude-3.5-sonnet',
            expectedOutboundModel: 'anthropic/claude-3.5-sonnet',
          },
        ];

        for (const tc of cases) {
          const dataDir = path.join(tmp, tc.name);
          const res = await runLeafSetup({
            runtime: 'api',
            provider: tc.provider,
            apiMode: 'chat',
            baseUrl: tc.baseUrl,
            model: tc.model,
            apiKeyFromStdin: 'sk-test-i4615-1234',
            dataDir,
            homeDir,
            env: baseEnv,
            nodeVersion: '24.15.0',
            skipLocalModels: true,
            fetchFn: createOfflineFetch() as never,
          });
          assert.equal(res.ok, true, `${tc.name} setup failed`);
          const policy = JSON.parse(fs.readFileSync(path.join(dataDir, 'policy.json'), 'utf8')) as {
            defaultModel?: string;
          };
          assert.equal(policy.defaultModel, tc.expectedPolicyDefault, `${tc.name} policy.defaultModel`);

          const turn = await captureFirstTurnApiWireProtocol(
            { ...baseEnv, LEAF_DATA_DIR: dataDir },
            policy.defaultModel!,
          );
          assert.equal(turn.providerKind, tc.provider, `${tc.name} providerKind`);
          assert.equal(turn.modelId, tc.expectedOutboundModel, `${tc.name} outbound model.id`);
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('leaf setup --base-url accepts LAN RFC1918 and Tailscale endpoints while blocking cloud metadata and 0.0.0.0', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-i5032-'));
      const homeDir = path.join(tmp, 'home');
      const emptyBin = path.join(tmp, 'empty-bin');
      fs.mkdirSync(homeDir, { recursive: true });
      fs.mkdirSync(emptyBin, { recursive: true });
      const baseEnv = { HOME: homeDir, PATH: emptyBin };

      try {
        for (const [name, baseUrl] of [
          ['lan-192', 'http://192.168.1.100:11434/v1'],
          ['lan-10', 'http://10.0.0.5:8000/v1'],
          ['lan-172', 'http://172.16.3.1:8000/v1'],
          ['tailscale-v4', 'http://100.64.1.2:8000/v1'],
          ['tailscale-v6', 'http://[fd7a:115c:a1e0::1]:8000/v1'],
        ] as const) {
          const dataDir = path.join(tmp, name);
          const res = await runLeafSetup({
            runtime: 'api',
            provider: 'custom',
            baseUrl,
            model: 'qwen2.5-coder:32b',
            apiKeyFromStdin: 'sk-local-gpu-key',
            dataDir,
            homeDir,
            env: baseEnv,
            nodeVersion: '24.15.0',
            skipLocalModels: true,
            fetchFn: createOfflineFetch() as never,
          });
          assert.equal(res.ok, true, `${name} (${baseUrl}) should succeed`);
          const keys = JSON.parse(fs.readFileSync(path.join(dataDir, 'provider-keys.json'), 'utf8')) as {
            providers?: { custom?: { baseUrl?: string } };
          };
          assert.equal(keys.providers?.custom?.baseUrl, baseUrl);
        }

        for (const badBaseUrl of [
          'http://169.254.169.254/v1',
          'http://100.100.100.200/v1',
          'http://metadata.google.internal/v1',
          'http://[fd00:ec2::254]/v1',
          'http://0.0.0.0:8000/v1',
        ]) {
          await assert.rejects(
            () =>
              runLeafSetup({
                runtime: 'api',
                provider: 'custom',
                baseUrl: badBaseUrl,
                model: 'demo',
                apiKeyFromStdin: 'sk-never-save',
                dataDir: path.join(tmp, 'blocked'),
                homeDir,
                env: baseEnv,
                nodeVersion: '24.15.0',
                skipLocalModels: true,
                fetchFn: createOfflineFetch() as never,
              }),
            /forbidden/i,
            `Expected ${badBaseUrl} to remain blocked`,
          );
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('keeps disk completely clean on non-zero readiness failures and preserves existing settings+policy atomically', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-atomic-fail-'));
      try {
        const homeDir = path.join(tmp, 'home');
        const binDir = path.join(tmp, 'bin');
        const fakePiAi = makeFakePiAiStub(tmp);
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(binDir, { recursive: true });

        // 1. Fresh dir + unset --api-key-env -> exit 1, zero files created (no half-baked settings.json without policy.json)
        const freshUnsetDir = path.join(tmp, 'fresh-unset');
        const unsetIo = captureIo();
        const unsetCode = await runLeafSetupCli(
          [
            '--runtime', 'api',
            '--provider', 'openai',
            '--api-key-env', 'MISSING_ATOMIC_TEST_API_KEY',
            '--data-dir', freshUnsetDir,
            '--home', homeDir,
            '--skip-local-models',
            '--json',
          ],
          {
            env: { HOME: homeDir, PATH: binDir, LEAF_PI_AI_PATH: fakePiAi },
            nodeVersion: '24.15.0',
            fetchFn: createOfflineFetch(),
            stdout: unsetIo.stdoutFn,
            stderr: unsetIo.stderrFn,
          },
        );
        assert.equal(unsetCode, 1);
        const unsetRes = JSON.parse(unsetIo.stdout) as LeafSetupResult;
        assert.equal(unsetRes.ok, false);
        assert.equal(unsetRes.configured, false);
        assert.deepEqual(unsetRes.filesWritten, []);
        assert.equal(fs.existsSync(freshUnsetDir), false, 'failed fresh setup must not even leave an empty dataDir behind');

        // 2. Pre-existing valid config remains byte-identical when a subsequent setup fails readiness (exit 1)
        const existingDir = path.join(tmp, 'existing-valid');
        const validSetup = await runLeafSetup({
          runtime: 'api',
          provider: 'openai',
          apiKeyFromStdin: 'sk-atomic-valid-1234',
          dataDir: existingDir,
          homeDir,
          env: { HOME: homeDir, PATH: binDir, LEAF_PI_AI_PATH: fakePiAi },
          nodeVersion: '24.15.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        assert.equal(validSetup.ok, true);
        assert.equal(validSetup.configured, true);
        const settingsBefore = fs.readFileSync(path.join(existingDir, 'settings.json'), 'utf8');
        const policyBefore = fs.readFileSync(path.join(existingDir, 'policy.json'), 'utf8');
        const keysBefore = fs.readFileSync(path.join(existingDir, 'provider-keys.json'), 'utf8');

        const failedReconfig = await runLeafSetup({
          runtime: 'api',
          provider: 'anthropic',
          apiKeyEnv: 'UNSET_RECONFIG_API_KEY',
          dataDir: existingDir,
          homeDir,
          env: { HOME: homeDir, PATH: binDir, LEAF_PI_AI_PATH: fakePiAi },
          nodeVersion: '24.15.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        assert.equal(failedReconfig.ok, false);
        assert.equal(failedReconfig.configured, false);
        assert.deepEqual(failedReconfig.filesWritten, []);
        assert.equal(fs.readFileSync(path.join(existingDir, 'settings.json'), 'utf8'), settingsBefore);
        assert.equal(fs.readFileSync(path.join(existingDir, 'policy.json'), 'utf8'), policyBefore);
        assert.equal(fs.readFileSync(path.join(existingDir, 'provider-keys.json'), 'utf8'), keysBefore);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('persists validated apiKeyEnv reference (never plaintext key) when setup --runtime auto detects OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY', async () => {
      const cases = [
        { provider: 'openai', envVar: 'OPENAI_API_KEY', keyValue: ['synthetic', 'openai', 'auto', '1001'].join('-') },
        { provider: 'anthropic', envVar: 'ANTHROPIC_API_KEY', keyValue: ['synthetic', 'anthropic', 'auto', '2002'].join('-') },
        { provider: 'gemini', envVar: 'GEMINI_API_KEY', keyValue: ['synthetic', 'gemini', 'auto', '3003'].join('-') },
      ] as const;

      for (const tc of cases) {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `leaf-auto-env-${tc.provider}-`));
        try {
          const homeDir = path.join(tmp, 'home');
          const binDir = path.join(tmp, 'bin');
          const dataDir = path.join(tmp, 'data');
          const fakePiAi = makeFakePiAiStub(tmp);
          fs.mkdirSync(homeDir, { recursive: true });
          fs.mkdirSync(binDir, { recursive: true });

          const res = await runLeafSetup({
            runtime: 'auto',
            dataDir,
            homeDir,
            env: {
              HOME: homeDir,
              PATH: binDir,
              LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
              LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
              LEAF_PI_AI_PATH: fakePiAi,
              [tc.envVar]: tc.keyValue,
            },
            nodeVersion: '24.21.0',
            skipLocalModels: true,
            fetchFn: createOfflineFetch(),
          });

          assert.equal(res.ok, true, `${tc.provider} setup should succeed`);
          assert.equal(res.configured, true, `${tc.provider} setup should be configured`);
          assert.equal(res.provider, tc.provider);
          assert.equal(res.apiKeyEnv, tc.envVar);

          const keysPath = path.join(dataDir, 'provider-keys.json');
          assert.equal(fs.existsSync(keysPath), true, `${tc.provider} should persist provider-keys.json`);
          const rawKeys = fs.readFileSync(keysPath, 'utf8');
          assert.equal(rawKeys.includes(tc.keyValue), false, `${tc.provider} must never write plaintext key to disk`);
          const parsed = JSON.parse(rawKeys) as {
            providers?: Record<string, { apiKeyEnv?: string; apiKey?: string; slots?: Array<{ id?: string; apiKeyEnv?: string; apiKey?: string }> }>;
          };
          const block = parsed.providers?.[tc.provider];
          const primarySlot = block?.slots?.[0];
          assert.equal(primarySlot?.apiKeyEnv ?? block?.apiKeyEnv, tc.envVar);
          assert.equal(primarySlot?.apiKey ?? block?.apiKey, undefined);
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      }
    });

    it('gives runtime-specific guidance for failed --runtime api --api-key-env and clears active runtime/model fields when unconfigured', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-failed-guidance-'));
      try {
        const homeDir = path.join(tmp, 'home');
        const binDir = path.join(tmp, 'bin');
        const dataDir = path.join(tmp, 'data');
        const fakePiAi = makeFakePiAiStub(tmp);
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(binDir, { recursive: true });
        const fakeCodex = path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
        fs.writeFileSync(
          fakeCodex,
          process.platform === 'win32'
            ? '@if "%1"=="login" exit /b 1\r\n@echo codex 0.1.0\r\n'
            : '#!/bin/sh\nif [ "$1" = "login" ]; then exit 1; fi\necho "codex 0.1.0"\n',
          { mode: 0o755 },
        );

        const baseEnv: NodeJS.ProcessEnv = {
          HOME: homeDir,
          PATH: binDir,
          LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
          LEAF_SKIP_SHELL_ENV_HYDRATION: '1',
          LEAF_PI_AI_PATH: fakePiAi,
        };

        const apiRes = await runLeafSetup({
          runtime: 'api',
          provider: 'openai',
          model: 'gpt-test',
          apiKeyEnv: 'MISSING_KEY',
          dataDir,
          homeDir,
          env: baseEnv,
          nodeVersion: '24.21.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        assert.equal(apiRes.ok, false);
        assert.equal(apiRes.configured, false);
        assert.equal(apiRes.selectedRuntime, 'api');
        assert.equal(apiRes.provider, 'openai');
        assert.equal(apiRes.rootRuntime, null);
        assert.equal(apiRes.projectRuntime, null);
        assert.equal(apiRes.model, null);
        assert.deepEqual(apiRes.filesWritten, []);
        assert.match(apiRes.hint ?? '', /MISSING_KEY/);
        assert.doesNotMatch(apiRes.hint ?? '', /codex login|agy acp --login|Detected local CLI/i);
        assert.doesNotMatch((apiRes.remediation ?? []).join('\n'), /codex login|agy acp --login/);
        assert.doesNotMatch(apiRes.hint ?? '', /[\u4e00-\u9fff]/);
        assert.doesNotMatch((apiRes.remediation ?? []).join('\n'), /[\u4e00-\u9fff]/);
        assert.equal(apiRes.doctor.runtimes.configured.rootRuntime, null);
        assert.equal(apiRes.doctor.runtimes.configured.defaultModel, null);
        const apiConfigCheck = apiRes.doctor.checks.find((c) => c.id === 'config');
        assert.equal(apiConfigCheck?.status, 'info');
        assert.doesNotMatch(apiConfigCheck?.detail ?? '', /rootRuntime=/);
        const apiHuman = formatLeafSetupHuman(apiRes);
        assert.match(apiHuman, /Leaf Agent Setup — NOT CONFIGURED/);
        assert.doesNotMatch(apiHuman, /\[OK\]\s+Leaf configuration:\s+rootRuntime=/);
        assert.doesNotMatch(apiHuman, /[\u4e00-\u9fff]/);

        const autoRes = await runLeafSetup({
          runtime: 'auto',
          dataDir,
          homeDir,
          env: baseEnv,
          nodeVersion: '24.21.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        assert.equal(autoRes.ok, false);
        assert.equal(autoRes.configured, false);
        assert.equal(autoRes.selectedRuntime, 'codex');
        assert.equal(autoRes.rootRuntime, null);
        assert.equal(autoRes.projectRuntime, null);
        assert.equal(autoRes.model, null);
        assert.deepEqual(autoRes.filesWritten, []);
        assert.equal(autoRes.doctor.runtimes.configured.rootRuntime, null);
        assert.equal(autoRes.doctor.runtimes.configured.defaultModel, null);
        const autoConfigCheck = autoRes.doctor.checks.find((c) => c.id === 'config');
        assert.equal(autoConfigCheck?.status, 'info');
        assert.doesNotMatch(autoConfigCheck?.detail ?? '', /rootRuntime=/);
        const autoHuman = formatLeafSetupHuman(autoRes);
        assert.match(autoHuman, /Leaf Agent Setup — NOT CONFIGURED/);
        assert.doesNotMatch(autoHuman, /\[OK\]\s+Leaf configuration:\s+rootRuntime=/);
        assert.doesNotMatch(autoHuman, /[\u4e00-\u9fff]/);

        // Signed-out local CLI exercises all CLI recovery guidance branches in English without ghost green config.
        const signedOutBin = path.join(tmp, 'signed-out-bin');
        installSignedOutCli(signedOutBin, 'codex');
        const signedOutEnv: NodeJS.ProcessEnv = { ...baseEnv, PATH: signedOutBin };
        const autoSignedOut = await runLeafSetup({
          runtime: 'auto',
          dataDir,
          homeDir,
          env: signedOutEnv,
          nodeVersion: '24.21.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        assert.equal(autoSignedOut.ok, false);
        assert.equal(autoSignedOut.configured, false);
        assert.match(autoSignedOut.hint ?? '', /Detected local CLI/i);
        assert.match((autoSignedOut.remediation ?? []).join('\n'), /codex login/);
        assert.doesNotMatch(formatLeafSetupHuman(autoSignedOut), /\[OK\]\s+Leaf configuration:\s+rootRuntime=/);
        assert.doesNotMatch(formatLeafSetupHuman(autoSignedOut), /[\u4e00-\u9fff]/);

        const explicitSignedOut = await runLeafSetup({
          runtime: 'codex',
          dataDir,
          homeDir,
          env: signedOutEnv,
          nodeVersion: '24.21.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        assert.equal(explicitSignedOut.ok, false);
        assert.equal(explicitSignedOut.configured, false);
        assert.match(explicitSignedOut.hint ?? '', /Detected codex CLI/i);
        assert.match((explicitSignedOut.remediation ?? []).join('\n'), /codex login/);
        assert.doesNotMatch(formatLeafSetupHuman(explicitSignedOut), /[\u4e00-\u9fff]/);

        const missingCliRes = await runLeafSetup({
          runtime: 'claude',
          dataDir,
          homeDir,
          env: signedOutEnv,
          nodeVersion: '24.21.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        assert.equal(missingCliRes.ok, false);
        assert.equal(missingCliRes.configured, false);
        assert.match(missingCliRes.hint ?? '', /claude CLI was not found on PATH/i);
        assert.doesNotMatch(formatLeafSetupHuman(missingCliRes), /\[OK\]\s+Leaf configuration:\s+rootRuntime=/);
        assert.doesNotMatch(formatLeafSetupHuman(missingCliRes), /[\u4e00-\u9fff]/);

        // Staged --api-key-stdin that fails readiness (e.g. custom missing --base-url) must not report ghost saved API credentials or config.
        const stagedKeyValue = ['sk', 'custom', 'staged', 'rollback', '1234'].join('-');
        const customRollbackRes = await runLeafSetup({
          runtime: 'api',
          provider: 'custom',
          apiKeyFromStdin: stagedKeyValue,
          dataDir,
          homeDir,
          env: baseEnv,
          nodeVersion: '24.21.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        assert.equal(customRollbackRes.ok, false);
        assert.equal(customRollbackRes.configured, false);
        assert.deepEqual(customRollbackRes.filesWritten, []);
        assert.equal(customRollbackRes.doctor.checks.find((c) => c.id === 'config')?.status, 'info');
        assert.equal(customRollbackRes.doctor.checks.find((c) => c.id === 'api_credentials')?.status, 'info');
        assert.equal(
          customRollbackRes.doctor.runtimes.apiProviders.some((p) => p.source === 'provider-keys.json'),
          false,
        );
        const customHuman = formatLeafSetupHuman(customRollbackRes);
        assert.doesNotMatch(customHuman, /\[OK\]\s+Leaf configuration:\s+rootRuntime=/);
        assert.doesNotMatch(customHuman, /\[OK\]\s+API credentials:.*provider-keys\.json/);
        assert.doesNotMatch(customHuman, /[\u4e00-\u9fff]/);

        // When disk already has a persisted config and a subsequent setup fails & rolls back,
        // doctor's config check must reflect the preserved persisted config (never the discarded staged runtime).
        const preservedDir = path.join(tmp, 'preserved-data');
        fs.mkdirSync(preservedDir, { recursive: true });
        fs.writeFileSync(
          path.join(preservedDir, 'settings.json'),
          `${JSON.stringify({ rootRuntime: 'claude-cli', onboardingCompleted: true })}\n`,
        );
        fs.writeFileSync(
          path.join(preservedDir, 'policy.json'),
          `${JSON.stringify({ schemaVersion: 1, defaultModel: 'claude' })}\n`,
        );
        const preservedRollback = await runLeafSetup({
          runtime: 'codex',
          dataDir: preservedDir,
          homeDir,
          env: baseEnv,
          nodeVersion: '24.21.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        assert.equal(preservedRollback.ok, false);
        assert.equal(preservedRollback.configured, false);
        assert.equal(preservedRollback.doctor.runtimes.configured.rootRuntime, 'claude-cli');
        assert.equal(preservedRollback.doctor.runtimes.configured.defaultModel, 'claude');
        const preservedConfigCheck = preservedRollback.doctor.checks.find((c) => c.id === 'config');
        assert.equal(preservedConfigCheck?.status, 'ok');
        assert.match(preservedConfigCheck?.detail ?? '', /rootRuntime=claude-cli/);
        assert.doesNotMatch(preservedConfigCheck?.detail ?? '', /codex-cli/);
        assert.doesNotMatch(formatLeafSetupHuman(preservedRollback), /[\u4e00-\u9fff]/);

        // When --force stages over corrupt settings.json and readiness fails before commit,
        // doctor must report the actual corrupt config failure on disk instead of a ghost [OK].
        const corruptDir = path.join(tmp, 'corrupt-data');
        fs.mkdirSync(corruptDir, { recursive: true });
        fs.writeFileSync(path.join(corruptDir, 'settings.json'), '{broken json', 'utf8');
        const corruptRollback = await runLeafSetup({
          runtime: 'codex',
          force: true,
          dataDir: corruptDir,
          homeDir,
          env: baseEnv,
          nodeVersion: '24.21.0',
          skipLocalModels: true,
          fetchFn: createOfflineFetch(),
        });
        assert.equal(corruptRollback.ok, false);
        assert.equal(corruptRollback.configured, false);
        assert.deepEqual(corruptRollback.filesWritten, []);
        const corruptConfigCheck = corruptRollback.doctor.checks.find((c) => c.id === 'config');
        assert.equal(corruptConfigCheck?.status, 'fail');
        assert.match(corruptConfigCheck?.detail ?? '', /Config error:/);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('resolves local-inline.json gateway URL and auth credential in `leaf setup import-history --apply`', async () => {
      const { runCliHistoryImport } = await import('../src/cli-history-import.ts');
      const { writeLocalInlineRuntimeState } = await import('../src/local-runtime-state.ts');
      const { readProcessIdentity } = await import('../../platform/src/index.ts');
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-import-history-cli-'));
      try {
        const dataDir = path.join(tmp, 'data');
        fs.mkdirSync(dataDir, { recursive: true });
        writeLocalInlineRuntimeState(dataDir, {
          pid: process.pid,
          ownerStartTime: readProcessIdentity(process.pid)?.startTime,
          mode: 'local',
          processModel: 'inline',
          gatewayUrl: 'http://127.0.0.1:19876',
          host: '127.0.0.1',
          port: 19876,
          dataDir,
          stateDbPath: path.join(dataDir, 'state.db'),
          socketPath: path.join(dataDir, 'kernel.sock'),
          startedAt: Date.now(),
          worktreeGcMounted: false,
        });

        const calls: Array<{ url: string; method?: string; auth?: string | null }> = [];
        const fetchImpl: typeof fetch = async (input, init) => {
          const headers = new Headers(init?.headers);
          calls.push({ url: String(input), method: init?.method, auth: headers.get('authorization') });
          return new Response(JSON.stringify({ ok: true, imported: 2 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        };
        const out: string[] = [];
        const err: string[] = [];
        const tokenValue = ['demo', 'session', 'token'].join('-');
        const code = await runCliHistoryImport(
          ['--apply', '--project', '/work/demo', '--data-dir', dataDir, '--token', tokenValue],
          { stdout: (s) => out.push(s), stderr: (s) => err.push(s), env: { HOME: tmp }, fetchImpl },
        );
        assert.equal(code, 0, err.join(''));
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.url, 'http://127.0.0.1:19876/api/onboarding/cli-history/import');
        assert.equal(calls[0]?.method, 'POST');
        assert.equal(calls[0]?.auth, `Bearer ${tokenValue}`);

        // Fails cleanly when no local Gateway is running instead of targeting hardcoded 127.0.0.1:3140.
        const emptyDataDir = path.join(tmp, 'empty-data');
        fs.mkdirSync(emptyDataDir, { recursive: true });
        const err2: string[] = [];
        const code2 = await runCliHistoryImport(
          ['--apply', '--project', '/work/demo', '--data-dir', emptyDataDir],
          { stdout: () => {}, stderr: (s) => err2.push(s), env: { HOME: tmp }, fetchImpl },
        );
        assert.equal(code2, 2);
        assert.match(err2.join(''), /No running Leaf Gateway found/);
        assert.equal(calls.length, 1);

        // Fails closed with exit 2 when --apply omits --project instead of silently returning preview exit 0.
        const outMissing: string[] = [];
        const errMissing: string[] = [];
        const codeMissing = await runCliHistoryImport(
          ['--apply', '--data-dir', dataDir],
          { stdout: (s) => outMissing.push(s), stderr: (s) => errMissing.push(s), env: { HOME: tmp }, fetchImpl },
        );
        assert.equal(codeMissing, 2);
        assert.equal(outMissing.join(''), '');
        assert.match(errMissing.join(''), /--apply requires at least one --project <dir>/);
        assert.equal(calls.length, 1);

        const outMissingJson: string[] = [];
        const errMissingJson: string[] = [];
        const codeMissingJson = await runCliHistoryImport(
          ['--apply', '--json'],
          { stdout: (s) => outMissingJson.push(s), stderr: (s) => errMissingJson.push(s), env: { HOME: tmp }, fetchImpl },
        );
        assert.equal(codeMissingJson, 2);
        assert.equal(outMissingJson.join(''), '');
        const parsedErr = JSON.parse(errMissingJson.join('')) as { event: string; error: string };
        assert.equal(parsedErr.event, 'cli.error');
        assert.match(parsedErr.error, /--apply requires at least one --project <dir>/);

        // Rejects empty --data-dir / --gateway-url with exit 2.
        for (const badFlags of [['--data-dir', '   '], ['--gateway-url', '']]) {
          const errBad: string[] = [];
          const codeBad = await runCliHistoryImport(badFlags, {
            stdout: () => {},
            stderr: (s) => errBad.push(s),
            env: { HOME: tmp },
            fetchImpl,
          });
          assert.equal(codeBad, 2);
          assert.match(errBad.join(''), /requires a non-empty/);
        }

        // Read-only preview without --apply still exits 0 and prints a clear empty-state message in text mode.
        const previewOut: string[] = [];
        const previewErr: string[] = [];
        const previewCode = await runCliHistoryImport(
          ['--json'],
          { stdout: (s) => previewOut.push(s), stderr: (s) => previewErr.push(s), env: { HOME: tmp }, fetchImpl },
        );
        assert.equal(previewCode, 0, previewErr.join(''));
        assert.equal(Array.isArray(JSON.parse(previewOut.join('')).projects), true);

        const emptyTextOut: string[] = [];
        const emptyTextErr: string[] = [];
        const emptyTextCode = await runCliHistoryImport(
          [],
          { stdout: (s) => emptyTextOut.push(s), stderr: (s) => emptyTextErr.push(s), env: { HOME: tmp }, fetchImpl },
        );
        assert.equal(emptyTextCode, 0, emptyTextErr.join(''));
        assert.match(emptyTextOut.join(''), /No importable local Claude Code or Codex CLI history found\./);

        const filteredEmptyOut: string[] = [];
        const filteredEmptyCode = await runCliHistoryImport(
          ['--project', path.join(tmp, 'nonexistent-project')],
          { stdout: (s) => filteredEmptyOut.push(s), stderr: () => {}, env: { HOME: tmp }, fetchImpl },
        );
        assert.equal(filteredEmptyCode, 0);
        assert.match(
          filteredEmptyOut.join(''),
          /No importable local Claude Code or Codex CLI history found for the specified project\(s\)\./,
        );

        // --help / -h returns exit 0 with clear usage text.
        const helpOut: string[] = [];
        const helpCode = await runCliHistoryImport(
          ['--help'],
          { stdout: (s) => helpOut.push(s), stderr: () => {}, env: { HOME: tmp }, fetchImpl },
        );
        assert.equal(helpCode, 0);
        assert.match(helpOut.join(''), /leaf setup import-history/);
        assert.match(helpOut.join(''), /--apply/);
        assert.match(helpOut.join(''), /--project <dir>/);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('refreshes embedded doctor snapshot after creating a brand-new data directory in `leaf setup`', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-setup-post-write-doctor-'));
      try {
        const freshDataDir = path.join(tmp, 'fresh-leaf-data');
        const workspaceDir = path.join(tmp, 'demo-workspace');
        fs.mkdirSync(workspaceDir, { recursive: true });
        assert.equal(fs.existsSync(freshDataDir), false);

        const setupRes = await runLeafSetup({
          runtime: 'api',
          provider: 'openai',
          model: 'gpt-4.1-mini',
          apiKeyFromStdin: ['test', 'openai', 'key', '12345678'].join('-'),
          dataDir: freshDataDir,
          homeDir: tmp,
          workspace: workspaceDir,
          skipLocalModels: true,
          env: { HOME: tmp, PATH: process.env.PATH ?? '' },
          nodeVersion: '24.15.0',
          fetchFn: async () => {
            throw new TypeError('offline');
          },
        });

        assert.equal(setupRes.ok, true);
        assert.equal(fs.existsSync(freshDataDir), true);
        const dataDirCheck = setupRes.doctor.checks.find((c) => c.id === 'data_dir');
        assert.equal(dataDirCheck?.status, 'ok');
        assert.doesNotMatch(dataDirCheck?.detail ?? '', /not created yet/i);
        assert.match(dataDirCheck?.detail ?? '', /writable/i);

        const gwCheck = setupRes.doctor.checks.find((c) => c.id === 'gateway');
        assert.doesNotMatch(gwCheck?.detail ?? '', /data directory not created yet/i);
        assert.doesNotMatch(setupRes.doctor.gateway.detail, /data directory not created yet/i);
        assert.equal(setupRes.doctor.runtimes.configured.onboardingCompleted, true);

        const human = formatLeafSetupHuman(setupRes);
        assert.doesNotMatch(human, /not created yet/i);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('hydrates POSIX login-shell PATH in `leaf doctor` under minimal GUI PATH while keeping custom opts.env isolated', async (t) => {
      if (process.platform === 'win32') {
        t.skip('POSIX login-shell hydration test only applies on Unix');
        return;
      }
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-doctor-shell-hydrate-'));
      try {
        const fakeHome = path.join(tmp, 'home');
        const customBin = path.join(tmp, 'custom-tools-bin');
        const dataDir = path.join(tmp, 'data');
        fs.mkdirSync(fakeHome, { recursive: true });
        fs.mkdirSync(customBin, { recursive: true });

        const opencodeBin = path.join(customBin, 'opencode');
        fs.writeFileSync(
          opencodeBin,
          '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "opencode 1.0.0"; exit 0; fi\nexit 0\n',
          { mode: 0o755 },
        );

        const minimalPath = '/usr/bin:/bin:/usr/sbin:/sbin';
        const profileLine = `export PATH="${customBin}:$PATH"\n`;
        fs.writeFileSync(path.join(fakeHome, '.bash_profile'), profileLine, 'utf8');
        fs.writeFileSync(path.join(fakeHome, '.zprofile'), profileLine, 'utf8');
        fs.writeFileSync(path.join(fakeHome, '.zshrc'), profileLine, 'utf8');

        // 1. Passing an explicit custom opts.env MUST stay isolated (no host login-shell hydration).
        const isolatedReport = await runLeafDoctor({
          dataDir,
          homeDir: fakeHome,
          skipLocalModels: true,
          env: { HOME: fakeHome, PATH: minimalPath, SHELL: '/bin/bash' },
          nodeVersion: '24.15.0',
          fetchFn: async () => {
            throw new TypeError('offline');
          },
        });
        const isolatedOpencode = isolatedReport.runtimes.clis.find((c) => c.id === 'opencode');
        assert.equal(isolatedOpencode?.found, false, 'Custom opts.env must remain strictly isolated');

        // 2. Explicit hydrateEnv hook in runLeafDoctor discovers non-standard PATH CLI cleanly.
        let hydrateCalls = 0;
        const hydratedInProcess = await runLeafDoctor({
          dataDir,
          homeDir: fakeHome,
          skipLocalModels: true,
          env: { HOME: fakeHome, PATH: minimalPath, SHELL: '/bin/bash' },
          nodeVersion: '24.15.0',
          fetchFn: async () => {
            throw new TypeError('offline');
          },
          hydrateEnv: async (baseEnv) => {
            hydrateCalls += 1;
            return { ...baseEnv, PATH: `${customBin}:${baseEnv.PATH ?? ''}`, LEAF_ENV_HYDRATED: '1' };
          },
        });
        assert.equal(hydrateCalls, 1);
        const hydratedOpencode = hydratedInProcess.runtimes.clis.find((c) => c.id === 'opencode');
        assert.equal(hydratedOpencode?.found, true);
        assert.equal(hydratedOpencode?.binaryPath, fs.realpathSync(opencodeBin));

        // 3. Real CLI subprocess `leaf doctor --json` under minimal GUI PATH hydrates from login shell profiles.
        const leafBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../bin/leaf.mjs');
        const shellsToTest: string[] = [];
        if (fs.existsSync('/bin/bash')) shellsToTest.push('/bin/bash');
        if (fs.existsSync('/bin/zsh')) shellsToTest.push('/bin/zsh');
        assert.ok(shellsToTest.length > 0, 'Expected at least /bin/bash or /bin/zsh on POSIX host');

        for (const shellPath of shellsToTest) {
          const child = spawnSync(
            process.execPath,
            [leafBin, 'doctor', '--json', '--data-dir', dataDir, '--skip-local-models'],
            {
              env: {
                HOME: fakeHome,
                PATH: minimalPath,
                SHELL: shellPath,
                TMPDIR: tmp,
                LANG: 'C.UTF-8',
              },
              encoding: 'utf8',
              timeout: 15_000,
            },
          );
          assert.ok(child.status === 0 || child.status === 1, `unexpected exit ${child.status}: ${child.stderr}`);
          const parsed = JSON.parse(child.stdout) as LeafDoctorReport;
          const cli = parsed.runtimes.clis.find((c) => c.id === 'opencode');
          assert.equal(cli?.found, true, `Expected opencode found via ${shellPath} profile hydration: ${child.stdout}`);
          assert.equal(cli?.binaryPath, fs.realpathSync(opencodeBin));
        }

        // 4. LEAF_SKIP_SHELL_ENV_HYDRATE=1 disables login-shell hydration deterministically.
        const skippedChild = spawnSync(
          process.execPath,
          [leafBin, 'doctor', '--json', '--data-dir', dataDir, '--skip-local-models'],
          {
            env: {
              HOME: fakeHome,
              PATH: minimalPath,
              SHELL: shellsToTest[0],
              TMPDIR: tmp,
              LANG: 'C.UTF-8',
              LEAF_SKIP_SHELL_ENV_HYDRATE: '1',
            },
            encoding: 'utf8',
            timeout: 15_000,
          },
        );
        assert.ok(skippedChild.status === 0 || skippedChild.status === 1, skippedChild.stderr);
        const skippedParsed = JSON.parse(skippedChild.stdout) as LeafDoctorReport;
        assert.equal(skippedParsed.runtimes.clis.find((c) => c.id === 'opencode')?.found, false);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('leaf doctor and leaf setup diagnose OpenCode v2 version_unsupported and authenticate supported v2 stored output', { skip: process.platform === 'win32' }, async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-opencode-v2-doctor-'));
      try {
        const homeDir = path.join(tmp, 'home');
        const dataDir = path.join(tmp, 'data');
        const binDir = path.join(tmp, 'bin');
        fs.mkdirSync(homeDir, { recursive: true });
        fs.mkdirSync(binDir, { recursive: true });

        const opencodeBin = path.join(binDir, 'opencode');
        const writeOpenCodeStub = (versionLine: string) => {
          fs.writeFileSync(
            opencodeBin,
            `#!/bin/sh
if [ "$1" = "--help" ]; then
  echo "OpenCode command line interface"
  exit 0
fi
if [ "$1" = "--version" ]; then
  echo "${versionLine}"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "list" ]; then
  printf 'OpenCode Console  Default                     stored\\n'
  exit 0
fi
exit 1
`,
            { mode: 0o755 },
          );
        };

        // 1. OpenCode v2.0.24 (below OAR >=2.0.27) -> version_unsupported, NOT "CLI login unconfirmed"
        writeOpenCodeStub('opencode v2.0.24');
        const env: NodeJS.ProcessEnv = {
          HOME: homeDir,
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: tmp,
          LEAF_SCAN_SKIP_SYSTEM_DIRS: '1',
          LEAF_SKIP_SHELL_ENV_HYDRATE: '1',
        };
        const doctorUnsupported = await runLeafDoctor({
          homeDir,
          dataDir,
          env,
          platform: process.platform,
          skipLocalModels: true,
        });
        const ocUnsupported = doctorUnsupported.runtimes.clis.find((c) => c.id === 'opencode');
        assert.equal(ocUnsupported?.found, true);
        assert.equal(ocUnsupported?.authStatus, 'unknown');
        assert.equal(ocUnsupported?.version, '2.0.24');
        assert.match(ocUnsupported?.detectionNote ?? '', /^CLI version unsupported \(2\.0\.24\):/);
        const localCheck = doctorUnsupported.checks.find((c) => c.id === 'local_runtimes');
        assert.match(localCheck?.detail ?? '', /Unsupported CLI version: opencode/);
        assert.ok(!localCheck?.detail.includes('CLI login unconfirmed'));

        const setupUnsupported = await runLeafSetup({
          runtime: 'opencode',
          homeDir,
          dataDir,
          env,
          platform: process.platform,
          skipLocalModels: true,
        });
        assert.equal(setupUnsupported.ok, false);
        assert.equal(setupUnsupported.configured, false);
        assert.ok(
          setupUnsupported.warnings.some((w) => w.includes('CLI version unsupported (2.0.24)')),
          `expected version unsupported warning, got: ${JSON.stringify(setupUnsupported.warnings)}`,
        );
        assert.ok(
          !setupUnsupported.warnings.some((w) => w.includes('login unconfirmed')),
          `must not emit misleading login unconfirmed warning: ${JSON.stringify(setupUnsupported.warnings)}`,
        );
        assert.match(setupUnsupported.hint ?? '', /not supported/i);

        // 2. OpenCode v2.0.27 with OpenCode v2 `stored` output -> authenticated & setup succeeds
        writeOpenCodeStub('opencode v2.0.27');
        const doctorSupported = await runLeafDoctor({
          homeDir,
          dataDir,
          env,
          platform: process.platform,
          skipLocalModels: true,
        });
        const ocSupported = doctorSupported.runtimes.clis.find((c) => c.id === 'opencode');
        assert.equal(ocSupported?.found, true);
        assert.equal(ocSupported?.authStatus, 'authenticated');
        assert.equal(ocSupported?.hasCredentialFile, true);

        const setupSupported = await runLeafSetup({
          runtime: 'opencode',
          homeDir,
          dataDir,
          env,
          platform: process.platform,
          skipLocalModels: true,
        });
        assert.equal(setupSupported.ok, true);
        assert.equal(setupSupported.configured, true);
        assert.equal(setupSupported.selectedRuntime, 'opencode');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });
});

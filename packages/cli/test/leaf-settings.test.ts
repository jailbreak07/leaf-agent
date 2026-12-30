import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import diagnosticsChannel from 'node:diagnostics_channel';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import { it } from 'node:test';
import { promisify } from 'node:util';
import { startGatewayStack } from '../../gateway/test/helpers/stack.ts';
import { PolicyStore, provisionInstanceHmacSecrets, resolveInstanceRootTokenSecretPath } from '../../platform/src/index.ts';
import { buildToolRuntimeEnv } from '../../runner/src/index.ts';
import { runLeafSettingsCli, type RunLeafSettingsCliOptions } from '../src/leaf-settings.ts';
import { writeLocalInlineRuntimeState } from '../src/local-runtime-state.ts';

const execFileAsync = promisify(execFile);
const leafBinPath = path.resolve(import.meta.dirname, '../bin/leaf.mjs');

interface SettingsCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

async function invokeSettingsCli(
  args: string[],
  opts: RunLeafSettingsCliOptions = {},
): Promise<SettingsCliResult> {
  let stdout = '';
  let stderr = '';
  const exitCode = await runLeafSettingsCli(args, {
    ...opts,
    stdout: (chunk) => {
      stdout += chunk;
      opts.stdout?.(chunk);
    },
    stderr: (chunk) => {
      stderr += chunk;
      opts.stderr?.(chunk);
    },
  });
  return { exitCode, stdout, stderr };
}

async function runSettingsCliOk(
  args: string[],
  opts: RunLeafSettingsCliOptions = {},
): Promise<SettingsCliResult> {
  const res = await invokeSettingsCli(args, opts);
  if (res.exitCode !== 0) {
    throw Object.assign(
      new Error(`leaf settings ${args.join(' ')} exited with ${res.exitCode}: ${res.stderr || res.stdout}`),
      { code: res.exitCode, stdout: res.stdout, stderr: res.stderr },
    );
  }
  return res;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function runSettingsJson(args: string[], opts: RunLeafSettingsCliOptions = {}): Promise<any> {
  return JSON.parse((await runSettingsCliOk(args, opts)).stdout);
}

function makeIsolatedCliEnv(isolatedHome: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith('LEAF_') || /^(https?|all|no)_proxy$/i.test(k)) continue;
    env[k] = v;
  }
  env.HOME = isolatedHome;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

it('leaf settings uses the desktop port, requires root, reports changes and fails closed offline', async t => {
  const host: NodeJS.ProcessEnv = {};
  const stack = await startGatewayStack({
    seed: (_db, { settingsPath }) => {
      writeFileSync(settingsPath, JSON.stringify({ onboardingCompleted: true }));
    },
    gatewayOptions: ({ dir }) => {
      Object.assign(host, provisionInstanceHmacSecrets(dir, {}), { LEAF_DATA_DIR: dir });
      return { authPassphrase: 'test-cli-password', env: host };
    },
  });
  t.after(stack.cleanup);
  const turn = (actorKind: string) => buildToolRuntimeEnv({
    actorId: actorKind, actorKind, dbPath: stack.dbPath, tracesDir: stack.tracesDir,
    socketPath: stack.socketPath, worktreeRoot: stack.dir, env: host,
  });
  const env = makeIsolatedCliEnv(stack.dir, turn('root'));
  assert.ok(env.LEAF_ROOT_TOKEN);
  assert.equal(env.LEAF_ROOT_TOKEN_SECRET, undefined);
  assert.equal(turn('worker').LEAF_ROOT_TOKEN, undefined);
  writeFileSync(path.join(stack.dir, 'desktop-port'), String(stack.port));
  const cli = (...args: string[]) => runSettingsJson(args, { env });
  const change = await cli('set', 'uiPrefs.theme=dark', 'uiPrefs.toastNotify=false');
  assert.equal(change.offline, false);
  assert.equal(change.before.uiPrefs.theme, 'system');
  assert.equal(change.after.uiPrefs.theme, 'dark');
  assert.equal((await cli('get', 'uiPrefs.toastNotify')).settings['uiPrefs.toastNotify'], false);
  assert.equal((await cli('reset', 'uiPrefs.theme')).after.uiPrefs.theme, 'system');
  assert.equal((await cli('autopilot')).mode, 'daily');
  assert.equal((await cli('autopilot', '2h')).mode, 'timed');
  assert.equal((await cli('autopilot', 'stop')).mode, 'daily');
  assert.ok(await cli('lan'));
  assert.equal((await cli('lan', 'off')).enabled, false);
  host.LEAF_GATEWAY_PORT = String(stack.port);
  env.LEAF_GATEWAY_PORT = turn('root').LEAF_GATEWAY_PORT;
  assert.equal(env.LEAF_GATEWAY_PORT, String(stack.port));
  const limits = await cli('set', 'dailyBudgetCents=2500', 'cliMaxConcurrent.claude=3', 'reasoningEffort=high');
  assert.equal(limits.after.dailyBudgetCents, 2500);
  assert.equal(limits.after.cliMaxConcurrent['cli-claude-code'], 3);
  assert.equal(limits.after.reasoningEffort, 'high');
  assert.equal(limits.after.maxConcurrent, 3);
  const current = (await cli('get', 'budget', 'cliMaxConcurrent.claude')).settings;
  assert.equal(current.dailyBudgetCents, 2500);
  assert.equal(current['cliMaxConcurrent.claude'], 3);
  assert.equal((await cli('reset', 'dailyBudgetCents')).after.dailyBudgetCents, null);
  await assert.rejects(cli('lan', 'on'), /desktop app/);
  await assert.rejects(cli('set', 'apiKey=example'), /Unsupported/);
  await assert.rejects(cli('set', 'uiPrefs.chatWidth=12'), /Unknown/);
  const token = env.LEAF_ROOT_TOKEN;
  env.LEAF_ROOT_TOKEN = '';
  await assert.rejects(cli('set', 'uiPrefs.skin=linen'), /403/);
  env.LEAF_ROOT_TOKEN = 'invalid';
  await assert.rejects(cli('set', 'uiPrefs.skin=linen'), /403/);
  await stack.gateway.close();
  await assert.rejects(cli('set', 'uiPrefs.skin=linen'), /403/);
  env.LEAF_ROOT_TOKEN = token;
  assert.equal((await cli('set', 'uiPrefs.skin=linen')).offline, true);
  const prefs = JSON.parse(readFileSync(stack.settingsPath, 'utf8')).uiPrefs;
  assert.deepEqual(prefs, { theme: 'system', toastNotify: false, skin: 'linen' });
  await assert.rejects(cli('set', 'workspaceDir=/tmp'), /Start Leaf/);
  writeFileSync(stack.settingsPath, '{');
  await assert.rejects(cli('set', 'uiPrefs.skin=slate'));
  assert.equal(readFileSync(stack.settingsPath, 'utf8'), '{');
});

it('parallel leaf settings set cliMaxConcurrent.<cli>=N retains all keys and sums maxConcurrent across rounds', async t => {
  const host: NodeJS.ProcessEnv = {};
  let policyStore!: PolicyStore;
  const stack = await startGatewayStack({
    gatewayOptions: ({ dir }) => {
      const isolatedHome = path.join(dir, 'home');
      mkdirSync(isolatedHome, { recursive: true });
      policyStore = new PolicyStore({
        policyFilePath: path.join(dir, 'policy.json'),
        env: { HOME: isolatedHome },
        warnStream: { write: () => true },
      });
      Object.assign(host, provisionInstanceHmacSecrets(dir, {}), {
        HOME: isolatedHome,
        LEAF_DATA_DIR: dir,
      });
      return { authPassphrase: 'test-cli-password', env: host, policyStore };
    },
  });
  t.after(stack.cleanup);
  host.LEAF_GATEWAY_PORT = String(stack.port);

  // Strip inherited LEAF_* and proxy variables and isolate HOME to the temp stack dir.
  const baseEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (k.startsWith('LEAF_') || /^(https?|all|no)_proxy$/i.test(k)) continue;
    baseEnv[k] = v;
  }
  const turnEnv = buildToolRuntimeEnv({
    actorId: 'root',
    actorKind: 'root',
    dbPath: stack.dbPath,
    tracesDir: stack.tracesDir,
    socketPath: stack.socketPath,
    worktreeRoot: stack.dir,
    env: host,
  });
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ...turnEnv,
    HOME: host.HOME,
    LEAF_DATA_DIR: stack.dir,
    LEAF_STATE_DB: stack.dbPath,
    LEAF_TRACES_DIR: stack.tracesDir,
    LEAF_KERNEL_SOCK: stack.socketPath,
    LEAF_KERNEL_SOCKET: stack.socketPath,
    LEAF_GATEWAY_PORT: String(stack.port),
  };
  delete env.LEAF_CTX_PROXY_SOCK;

  interface RoundBarrier {
    getsCompleted: number;
    putsStarted: number;
    requestOrder: string[];
    bothGetsDone: Promise<void>;
    releaseGets: () => void;
    abortGets: (err: unknown) => void;
  }

  const createRoundBarrier = (): RoundBarrier => {
    let releaseGets!: () => void;
    let abortGets!: (err: unknown) => void;
    const bothGetsDone = new Promise<void>((resolve, reject) => {
      releaseGets = resolve;
      abortGets = reject;
    });
    return {
      getsCompleted: 0,
      putsStarted: 0,
      requestOrder: [],
      bothGetsDone,
      releaseGets,
      abortGets,
    };
  };

  let serverRoundTracking = false;
  let serverGetsFinished = 0;
  let serverPutsStarted = 0;
  let serverOrder: string[] = [];
  const onServerRequestStart = (raw: unknown) => {
    if (!serverRoundTracking || !raw || typeof raw !== 'object') return;
    const msg = raw as { request?: IncomingMessage; response?: ServerResponse; socket?: Socket };
    if (msg.socket?.localPort !== stack.port || msg.request?.url !== '/api/settings') return;
    if (msg.request.method === 'GET') {
      msg.response?.once('finish', () => {
        if (!serverRoundTracking) return;
        serverGetsFinished += 1;
        serverOrder.push(`GET_${serverGetsFinished}`);
      });
    } else if (msg.request.method === 'PUT') {
      serverPutsStarted += 1;
      serverOrder.push(`PUT_${serverPutsStarted}`);
    }
  };
  diagnosticsChannel.subscribe('http.server.request.start', onServerRequestStart);
  t.after(() => {
    diagnosticsChannel.unsubscribe('http.server.request.start', onServerRequestStart);
  });

  let activeBarrier: RoundBarrier | null = null;
  const cli = (...args: string[]) =>
    runSettingsJson(args, {
      env,
      onGatewayRequest: async (req, proceed) => {
        const barrier = activeBarrier;
        if (!barrier || req.route !== 'settings') return proceed();
        if (req.method === 'GET') {
          let snapshot: Record<string, unknown>;
          try {
            snapshot = await proceed();
          } catch (err) {
            barrier.abortGets(err);
            throw err;
          }
          barrier.getsCompleted += 1;
          barrier.requestOrder.push(`GET_${barrier.getsCompleted}`);
          if (barrier.getsCompleted >= 2) {
            barrier.releaseGets();
          }
          await barrier.bothGetsDone;
          return snapshot;
        }
        if (req.method === 'PUT') {
          await barrier.bothGetsDone;
          barrier.putsStarted += 1;
          barrier.requestOrder.push(`PUT_${barrier.putsStarted}`);
          return proceed();
        }
        return proceed();
      },
    });

  for (let round = 0; round < 10; round += 1) {
    await cli('reset', 'cliMaxConcurrent', 'maxConcurrent');

    const barrier = createRoundBarrier();
    activeBarrier = barrier;
    serverGetsFinished = 0;
    serverPutsStarted = 0;
    serverOrder = [];
    serverRoundTracking = true;
    let codexRes;
    let claudeRes;
    try {
      [codexRes, claudeRes] = await Promise.all([
        cli('set', 'cliMaxConcurrent.codex=4'),
        cli('set', 'cliMaxConcurrent.claude=5'),
      ]);
    } finally {
      activeBarrier = null;
      serverRoundTracking = false;
    }

    assert.deepEqual(
      barrier.requestOrder,
      ['GET_1', 'GET_2', 'PUT_1', 'PUT_2'],
      `round ${round}: GET_1 and GET_2 must both complete before PUT_1`,
    );
    assert.deepEqual(
      serverOrder,
      ['GET_1', 'GET_2', 'PUT_1', 'PUT_2'],
      `round ${round}: Gateway must finish serving GET_1 and GET_2 before PUT_1 arrives`,
    );
    assert.equal(codexRes.offline, false);
    assert.equal(claudeRes.offline, false);
    assert.equal(codexRes.before.cliMaxConcurrent, null, `round ${round}: codex set must read pre-write snapshot`);
    assert.equal(claudeRes.before.cliMaxConcurrent, null, `round ${round}: claude set must read pre-write snapshot`);

    const live = (await cli('get', 'cliMaxConcurrent', 'maxConcurrent')).settings;
    assert.deepEqual(
      live.cliMaxConcurrent,
      { 'cli-codex': 4, 'cli-claude-code': 5 },
      `round ${round}: both CLI concurrency updates must be retained`,
    );
    assert.equal(live.maxConcurrent, 9, `round ${round}: total maxConcurrent must be 9`);

    const onDisk = JSON.parse(readFileSync(stack.settingsPath, 'utf8'));
    assert.deepEqual(onDisk.cliMaxConcurrent, { 'cli-codex': 4, 'cli-claude-code': 5 });
    assert.equal(onDisk.maxConcurrent, 9);
    assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, 9);
  }

  // Keep 1 lightweight real bin/leaf.mjs settings subprocess smoke check for CLI binary wiring parity.
  const subprocessSmoke = JSON.parse(
    (await execFileAsync(process.execPath, [leafBinPath, 'settings', 'get', 'cliMaxConcurrent', 'maxConcurrent'], { env })).stdout,
  );
  assert.equal(subprocessSmoke.offline, false);
  assert.deepEqual(subprocessSmoke.settings.cliMaxConcurrent, { 'cli-codex': 4, 'cli-claude-code': 5 });
  assert.equal(subprocessSmoke.settings.maxConcurrent, 9);

  // Single-key reset removes only the targeted CLI and recalculates maxConcurrent.
  const afterSingleReset = await cli('reset', 'cliMaxConcurrent.codex');
  assert.deepEqual(afterSingleReset.after.cliMaxConcurrent, { 'cli-claude-code': 5 });
  assert.equal(afterSingleReset.after.maxConcurrent, 5);
  assert.equal(policyStore.getSnapshot({ force: true }).policy.runnerMaxConcurrency, 5);

  // Whole-key reset removes cliMaxConcurrent cleanly.
  const afterFullReset = await cli('reset', 'cliMaxConcurrent');
  assert.equal(afterFullReset.after.cliMaxConcurrent, null);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(stack.settingsPath, 'utf8')), 'cliMaxConcurrent'), false);

  // Offline concurrent writes serialize via RuntimeSettingsStore write lock and keep both uiPrefs keys.
  await stack.gateway.close();
  const [themeRes, skinRes] = await Promise.all([
    cli('set', 'uiPrefs.theme=dark'),
    cli('set', 'uiPrefs.skin=linen'),
  ]);
  assert.equal(themeRes.offline, true);
  assert.equal(skinRes.offline, true);
  const offlinePrefs = JSON.parse(readFileSync(stack.settingsPath, 'utf8')).uiPrefs;
  assert.equal(offlinePrefs.theme, 'dark');
  assert.equal(offlinePrefs.skin, 'linen');
});

it('local terminal auto-mints short-lived root token via 0600 secret + --data-dir while preserving worker isolation', async t => {
  const host: NodeJS.ProcessEnv = {};
  const stack = await startGatewayStack({
    seed({ raw }) {
      raw.exec("INSERT INTO actors(id, kind, name, status, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 1)");
    },
    gatewayOptions: ({ dir }) => {
      const isolatedHome = path.join(dir, 'home');
      mkdirSync(isolatedHome, { recursive: true });
      Object.assign(host, provisionInstanceHmacSecrets(dir, {}), {
        HOME: isolatedHome,
        LEAF_DATA_DIR: dir,
      });
      return { authPassphrase: 'test-cli-password', env: host };
    },
  });
  t.after(stack.cleanup);

  writeLocalInlineRuntimeState(stack.dir, {
    pid: process.pid,
    mode: 'local',
    processModel: 'inline',
    gatewayUrl: stack.baseUrl,
    host: '127.0.0.1',
    port: stack.port,
    dataDir: stack.dir,
    stateDbPath: stack.dbPath,
    socketPath: stack.socketPath,
    startedAt: Date.now(),
    worktreeGcMounted: false,
  });

  const terminalEnv = makeIsolatedCliEnv(host.HOME!);
  const runCli = (args: string[], env: NodeJS.ProcessEnv = terminalEnv) =>
    runSettingsCliOk(args, { env });

  // Local terminal with NO LEAF_ROOT_TOKEN / LEAF_DATA_DIR works via --data-dir (both forms & positions)
  const initial = JSON.parse((await runCli(['get', '--data-dir', stack.dir])).stdout);
  assert.equal(initial.offline, false);
  assert.equal(initial.settings.uiPrefs.theme, 'system');

  const updated = JSON.parse((await runCli([`--data-dir=${stack.dir}`, 'set', 'uiPrefs.theme=dark'])).stdout);
  assert.equal(updated.offline, false);
  assert.equal(updated.after.uiPrefs.theme, 'dark');

  const autopilot = JSON.parse((await runCli(['autopilot', 'stop', '--data-dir', stack.dir])).stdout);
  assert.equal(autopilot.mode, 'daily');

  // Missing --data-dir value fails cleanly
  await assert.rejects(runCli(['get', '--data-dir']), /Missing value for --data-dir/);

  // Worker isolation boundary #1: active capability proxy MUST NOT read 0600 secret even with --data-dir
  const proxiedEnv = makeIsolatedCliEnv(host.HOME!, {
    LEAF_DATA_DIR: stack.dir,
    LEAF_CTX_PROXY_SOCK: stack.socketPath,
  });
  await assert.rejects(runCli(['get', '--data-dir', stack.dir], proxiedEnv), /403 Root settings access required/);

  // Worker isolation boundary #2: bound worker turn env MUST NOT auto-mint even without LEAF_CTX_PROXY_SOCK
  const workerTurn = buildToolRuntimeEnv({
    actorId: 'worker-1',
    actorKind: 'worker',
    dbPath: stack.dbPath,
    tracesDir: stack.tracesDir,
    socketPath: stack.socketPath,
    worktreeRoot: stack.dir,
    env: host,
  });
  const workerEnv = makeIsolatedCliEnv(host.HOME!, workerTurn);
  await assert.rejects(runCli(['get', '--data-dir', stack.dir], workerEnv), /403 Root settings access required/);

  // Local terminal offline fallback honors --data-dir and ignores unrelated ambient LEAF_SETTINGS_PATH
  await stack.gateway.close();
  const unrelatedSettings = path.join(stack.dir, 'unrelated-settings.json');
  const offlineEnv = makeIsolatedCliEnv(host.HOME!, { LEAF_SETTINGS_PATH: unrelatedSettings });
  const offlineSet = JSON.parse((await runCli(['set', 'uiPrefs.skin=slate', '--data-dir', stack.dir], offlineEnv)).stdout);
  assert.equal(offlineSet.offline, true);
  assert.equal(JSON.parse(readFileSync(stack.settingsPath, 'utf8')).uiPrefs.skin, 'slate');

  // Insecure (0644) or missing instance secret fails closed with 403
  if (process.platform !== 'win32') {
    const secretPath = resolveInstanceRootTokenSecretPath(stack.dir);
    chmodSync(secretPath, 0o644);
    await assert.rejects(runCli(['get', '--data-dir', stack.dir]), /403 Root settings access required/);
  }
});

it('surfaces Gateway 4xx error JSON (PROVIDER_NOT_CONFIGURED, MODEL_PROVIDER_MISMATCH, WORKSPACE_BUDGET_EXCEEDED)', async t => {
  const host: NodeJS.ProcessEnv = {};
  let providerKeysPath = '';
  const stack = await startGatewayStack({
    seed({ raw }) {
      raw.exec("INSERT INTO actors(id, kind, name, status, model, updated_at) VALUES ('agent1', 'root', 'Master', 'idle', 'openai/gpt-5.4', 1)");
      raw.prepare(
        `INSERT INTO api_spend (accounting_id, actor_id, cost_microcents, cost_cents, remainder, created_at, meta)
         VALUES ('i5034-budget-1', 'agent1', 500000000, 500, 0, ?, '{"billingMode":"billed"}')`,
      ).run(Date.now());
    },
    gatewayOptions: ({ dir }) => {
      const isolatedHome = path.join(dir, 'home');
      mkdirSync(isolatedHome, { recursive: true });
      providerKeysPath = path.join(dir, 'provider-keys.json');
      Object.assign(host, provisionInstanceHmacSecrets(dir, {}), {
        HOME: isolatedHome,
        LEAF_DATA_DIR: dir,
      });
      return { authPassphrase: 'test-cli-password', env: host, providerKeysPath };
    },
  });
  t.after(stack.cleanup);

  writeLocalInlineRuntimeState(stack.dir, {
    pid: process.pid,
    mode: 'local',
    processModel: 'inline',
    gatewayUrl: stack.baseUrl,
    host: '127.0.0.1',
    port: stack.port,
    dataDir: stack.dir,
    stateDbPath: stack.dbPath,
    socketPath: stack.socketPath,
    startedAt: Date.now(),
    worktreeGcMounted: false,
  });

  const terminalEnv = makeIsolatedCliEnv(host.HOME!);
  const runCliExpectFail = async (args: string[]) => {
    const res = await invokeSettingsCli(args, { env: terminalEnv });
    if (res.exitCode === 0) {
      assert.fail(`Expected command to fail: leaf settings ${args.join(' ')}`);
    }
    return { stderr: res.stderr, stdout: res.stdout, code: res.exitCode };
  };

  // 1. PROVIDER_NOT_CONFIGURED (HTTP 400)
  const unconfigured = await runCliExpectFail(['set', 'rootRuntime=api', 'activeProviderKind=anthropic', '--data-dir', stack.dir]);
  assert.match(unconfigured.stderr ?? '', /HTTP 400 \[PROVIDER_NOT_CONFIGURED\]/);
  assert.match(unconfigured.stderr ?? '', /anthropic/);

  // --json preserves structured JSON error on stderr with code & message
  const unconfiguredJson = await runCliExpectFail(['--json', 'set', 'rootRuntime=api', 'activeProviderKind=anthropic', '--data-dir', stack.dir]);
  const parsedErr = JSON.parse((unconfiguredJson.stderr ?? '').trim()) as { error?: string };
  assert.match(parsedErr.error ?? '', /PROVIDER_NOT_CONFIGURED/);

  // Configure OpenAI key via owner passphrase so active provider is openai, then trigger MODEL_PROVIDER_MISMATCH (HTTP 400)
  const addOpenAi = await fetch(`${stack.baseUrl}/api/settings/provider-keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-cli-password' },
    body: JSON.stringify({ provider: 'openai', apiKey: 'sk-openai-i5034-test', setAsRuntime: true, model: 'gpt-4.1' }),
  });
  assert.equal(addOpenAi.status, 200, await addOpenAi.text());

  const mismatch = await runCliExpectFail(['set', 'rootRuntime=api', 'model.root=claude-sonnet-4-6', '--data-dir', stack.dir]);
  assert.match(mismatch.stderr ?? '', /HTTP 400 \[MODEL_PROVIDER_MISMATCH\]/);
  assert.match(mismatch.stderr ?? '', /claude-sonnet-4-6/);

  // 3. Budget refusal WORKSPACE_BUDGET_EXCEEDED (HTTP 409) on autopilot
  const setCap = await runSettingsJson(['set', 'dailyBudgetCents=100', '--data-dir', stack.dir], { env: terminalEnv });
  assert.equal(setCap.offline, false);
  assert.equal(setCap.after.dailyBudgetCents, 100);

  const budgetRefused = await runCliExpectFail(['autopilot', '2h', '--data-dir', stack.dir]);
  assert.match(budgetRefused.stderr ?? '', /HTTP 409 \[WORKSPACE_BUDGET_EXCEEDED\]/);
  assert.match(budgetRefused.stderr ?? '', /预算|消费|budget/i);
});

it('connects to IPv6 [::1] Gateway from local-inline.json online (never silently falls back offline) and rejects non-loopback SSRF targets', async t => {
  const host: NodeJS.ProcessEnv = {};
  const stack = await startGatewayStack({
    gatewayOptions: ({ dir }) => {
      const isolatedHome = path.join(dir, 'home');
      mkdirSync(isolatedHome, { recursive: true });
      Object.assign(host, provisionInstanceHmacSecrets(dir, {}), {
        HOME: isolatedHome,
        LEAF_DATA_DIR: dir,
      });
      return { host: '::1', authPassphrase: 'test-cli-password', env: host };
    },
  });
  t.after(stack.cleanup);
  assert.match(stack.baseUrl, /^http:\/\/\[::1\]:\d+$/);

  writeLocalInlineRuntimeState(stack.dir, {
    pid: process.pid,
    mode: 'local',
    processModel: 'inline',
    gatewayUrl: stack.baseUrl,
    host: '::1',
    port: stack.port,
    dataDir: stack.dir,
    stateDbPath: stack.dbPath,
    socketPath: stack.socketPath,
    startedAt: Date.now(),
    worktreeGcMounted: false,
  });

  const terminalEnv = makeIsolatedCliEnv(host.HOME!);
  const runCli = (args: string[], env: NodeJS.ProcessEnv = terminalEnv) =>
    runSettingsJson(args, { env });

  // Online read + UI write + online-only concurrency write all hit IPv6 ::1 Gateway directly
  const got = await runCli(['get', '--data-dir', stack.dir]);
  assert.equal(got.offline, false);

  const uiWrite = await runCli(['set', 'uiPrefs.theme=dark', '--data-dir', stack.dir]);
  assert.equal(uiWrite.offline, false);
  assert.equal(uiWrite.after.uiPrefs.theme, 'dark');

  const onlineOnlyWrite = await runCli(['set', 'cliMaxConcurrent.claude=2', '--data-dir', stack.dir]);
  assert.equal(onlineOnlyWrite.offline, false);
  assert.equal(onlineOnlyWrite.after.cliMaxConcurrent['cli-claude-code'], 2);

  // Verify live Gateway state reflects the change (proving it was synced online, not written behind Gateway's back)
  const liveSettings = await (await fetch(`${stack.baseUrl}/api/settings`, {
    headers: { authorization: 'Bearer test-cli-password' },
  })).json() as { settings: { uiPrefs?: { theme?: string }; cliMaxConcurrent?: Record<string, number> } };
  assert.equal(liveSettings.settings.uiPrefs?.theme, 'dark');
  assert.equal(liveSettings.settings.cliMaxConcurrent?.['cli-claude-code'], 2);

  // Wildcard IPv6 "::" in local-inline.json normalizes to [::1] and connects online
  writeLocalInlineRuntimeState(stack.dir, {
    pid: process.pid,
    mode: 'server',
    processModel: 'inline',
    gatewayUrl: `http://[::]:${stack.port}`,
    host: '::',
    port: stack.port,
    dataDir: stack.dir,
    stateDbPath: stack.dbPath,
    socketPath: stack.socketPath,
    startedAt: Date.now(),
    worktreeGcMounted: false,
  });
  const wildcardGot = await runCli(['get', 'uiPrefs.theme', '--data-dir', stack.dir]);
  assert.equal(wildcardGot.offline, false);
  assert.equal(wildcardGot.settings['uiPrefs.theme'], 'dark');

  // Tampered non-loopback local-inline.json is ignored and non-loopback env host fails closed (never sends token off-box)
  writeLocalInlineRuntimeState(stack.dir, {
    pid: process.pid,
    mode: 'server',
    processModel: 'inline',
    gatewayUrl: `http://198.51.100.10:${stack.port}`,
    host: '198.51.100.10',
    port: stack.port,
    dataDir: stack.dir,
    stateDbPath: stack.dbPath,
    socketPath: stack.socketPath,
    startedAt: Date.now(),
    worktreeGcMounted: false,
  });
  await assert.rejects(
    runSettingsJson(['get'], {
      env: makeIsolatedCliEnv(host.HOME!, {
        LEAF_DATA_DIR: stack.dir,
        LEAF_GATEWAY_HOST: '198.51.100.10',
        LEAF_GATEWAY_PORT: String(stack.port),
      }),
    }),
    /Invalid Gateway host|loopback/i,
  );
});

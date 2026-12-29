import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildAgyCliArgs as buildHarnessAgyCliArgs } from '../../harness/src/index.ts';
import { readCliProbeDiskCache, writeCliProbeDiskCache } from '../../node/src/index.ts';
import { resolveTurnExecutionPlan } from '../../platform/src/index.ts';
import { createApiHarnessSession } from '../src/api-harness-driver.ts';
import { createRunnerHarnessRegistry, resolveNativeDriverInvocation, resolveNativeHarnessTarget } from '../src/harness-turn-executors.ts';
import { resolveActorRuntimeMode } from '../src/harness-turn-helpers.ts';
import {
  buildAgyCliArgs,
  normalizeAgyEffort,
  normalizeReasoningEffort,
  resolveApiReasoningEffort,
  resolveHarnessEffort,
  type AgyCliExecRequest,
  type AgyCliProcessExecutor,
} from '../src/harness-turn-runner.ts';
import {
  createModelProvider,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type PiAiRuntime,
} from '../src/pi-core/provider.ts';
import { runTurnLoop } from '../src/runner-loop.ts';
import { createKernelWithClient } from './helpers/kernel.ts';
import { withTmpDirSync } from './helpers/tmp.ts';

describe('Runtime mode precedence & native CLI driver resolution', () => {
  it('never allows LEAF_MODEL_PROVIDER or LEAF_PROVIDER to override explicit CLI model prefixes', () => {
    const cases: ReadonlyArray<{ model: string; expected: string }> = [
      { model: 'agy/gemini-4-neon', expected: 'agy-cli' },
      { model: 'agy-cli/gemini-4-neon', expected: 'agy-cli' },
      { model: 'codex/gpt-5.4', expected: 'codex-cli' },
      { model: 'codex-cli/gpt-5.4', expected: 'codex-cli' },
      { model: 'oar-codex/gpt-5.4', expected: 'codex-cli' },
      { model: 'claude/claude-opus-4-6', expected: 'claude-cli' },
      { model: 'claude-cli/claude-opus-4-6', expected: 'claude-cli' },
      { model: 'claude-code/claude-opus-4-6', expected: 'claude-cli' },
      { model: 'opencode', expected: 'opencode' },
      { model: 'opencode/gpt-5', expected: 'opencode' },
      { model: 'opencode-acp/gpt-5', expected: 'opencode' },
      { model: 'oar-opencode/gpt-5', expected: 'opencode' },
    ];
    for (const providerEnv of [
      { LEAF_MODEL_PROVIDER: 'gemini' },
      { LEAF_PROVIDER: 'gemini' },
      { LEAF_MODEL_PROVIDER: 'mock' },
      { LEAF_MODEL_PROVIDER: 'custom' },
      { LEAF_MODEL_PROVIDER: 'openai' },
    ]) {
      for (const kind of ['root', 'project', 'worker'] as const) {
        for (const { model, expected } of cases) {
          assert.equal(resolveActorRuntimeMode({ id: `${kind}-1`, kind, model }, { env: providerEnv, settings: {} }), expected);
        }
      }
    }
  });

  it('routes bare harness models consistently through planning, pools, and registered drivers', () => {
    const harnessRegistry = createRunnerHarnessRegistry({});
    for (const [model, cli] of [
      ['claude-sonnet-4-5', 'claude'], ['opus', 'claude'], ['gpt-5', 'codex'], ['codex-mini', 'codex'],
      ['o1', 'codex'], ['o3-mini', 'codex'], ['o4-mini', 'codex'], ['gemini-4-neon', 'agy'],
      ['unrecognized-model', 'agy'], ['opencode/claude-sonnet-4-5', 'opencode'],
    ]) {
      const actor = { id: 'root', kind: 'root', model };
      const plan = resolveTurnExecutionPlan({ actor, settings: { rootRuntime: 'harness' }, env: {} });
      assert.equal(plan.engine, 'pool:' + cli, model);
      assert.equal(resolveTurnExecutionPlan({ actor, explicitRuntimeMode: 'harness', env: {} }).rawCli, cli);
      const target = resolveNativeHarnessTarget({ runtimeMode: plan.runtimeMode, resolvedModelRaw: model, harnessRegistry, env: {} });
      assert.equal(target.rawCli, cli, model);
      const { driver } = resolveNativeDriverInvocation({
        harnessRegistry, driverId: target.driverId, effectiveRawCli: target.rawCli, resolvedModelRaw: model, env: {},
      });
      assert.equal(driver.continuationKey, cli, model);
    }
  });

  it('strips the default placeholder before invoking each registered native CLI driver', () => {
    const harnessRegistry = createRunnerHarnessRegistry({});
    for (const cli of ['agy', 'claude', 'codex', 'opencode', 'devin', 'kimi', 'pi']) {
      const resolvedModelRaw = (['agy', 'claude', 'codex'].includes(cli) ? cli + '-cli' : cli) + '/default';
      const { driverModel } = resolveNativeDriverInvocation({
        harnessRegistry, effectiveRawCli: cli, resolvedModelRaw, actorModel: resolvedModelRaw, env: {},
      });
      assert.equal(driverModel, undefined, cli);
    }
  });

  it('preserves settings.json rootRuntime/projectRuntime/actorRuntimes/runtimeMode over LEAF_MODEL_PROVIDER', () => {
    withTmpDirSync('leaf-mode-settings-', (tmp) => {
      const settingsPath = path.join(tmp, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli', projectRuntime: 'agy-cli', actorRuntimes: { 'worker-special': 'codex-cli' } }));
      const prodEnv: NodeJS.ProcessEnv = { LEAF_MODEL_PROVIDER: 'gemini' };

      assert.equal(resolveActorRuntimeMode({ id: 'agent1', kind: 'root', model: 'gemini-4-neon' }, { settingsPath, env: prodEnv }), 'agy-cli');
      assert.equal(resolveActorRuntimeMode({ id: 'agent1', kind: 'root', model: null }, { settingsPath, env: prodEnv }), 'agy-cli');
      assert.equal(resolveActorRuntimeMode({ id: 'agent208', kind: 'project', model: 'gemini-4-neon' }, { settingsPath, env: prodEnv }), 'agy-cli');
      assert.equal(resolveActorRuntimeMode({ id: 'dream-nightly', kind: 'worker', model: 'gemini-4-neon' }, { settingsPath, env: prodEnv }), 'agy-cli');
      assert.equal(resolveActorRuntimeMode({ id: 'worker-special', kind: 'worker', model: 'gpt-5.4' }, { settingsPath, env: prodEnv }), 'codex-cli');
      assert.equal(resolveActorRuntimeMode({ id: 'dev-verify-hol-a', kind: 'worker', model: 'mock/leaf-agent' }, { settingsPath, env: { LEAF_MODEL_PROVIDER: 'mock' } }), 'api');

      assert.equal(resolveActorRuntimeMode({ id: 'agent1', kind: 'root', model: 'gemini-4-neon' }, { settings: { rootRuntime: 'agy-cli' }, env: prodEnv }), 'agy-cli');
      assert.equal(resolveActorRuntimeMode({ id: 'agent208', kind: 'project', model: 'gemini-4-neon' }, { settings: { projectRuntime: 'codex-cli' }, env: prodEnv }), 'codex-cli');
      assert.equal(resolveActorRuntimeMode({ id: 'agent1', kind: 'root', model: 'gemini-4-neon' }, { settings: { runtimeMode: 'claude-cli' }, env: { LEAF_MODEL_PROVIDER: 'openai' } }), 'claude-cli');
    });
  });

  it('honors LEAF_TEST_FORCE_DRIVER right after opts.explicit while keeping delegate:/api: pinned to api', () => {
    const forceApiEnv: NodeJS.ProcessEnv = { LEAF_TEST_FORCE_DRIVER: 'api', LEAF_MODEL_PROVIDER: 'custom' };
    for (const model of ['agy-cli/gemini-4-neon', 'codex/gpt-5.4', 'claude/claude-opus-4-6', 'opencode/gpt-5']) {
      assert.equal(resolveActorRuntimeMode({ id: 'w1', kind: 'worker', model }, { env: forceApiEnv, settings: {} }), 'api');
    }
    assert.equal(resolveActorRuntimeMode({ id: 'agent1', kind: 'root', model: 'gemini-4-neon' }, { env: forceApiEnv, settings: { rootRuntime: 'agy-cli' } }), 'api');
    assert.equal(resolveActorRuntimeMode({ id: 'agent1', kind: 'root', model: 'gemini-4-neon' }, { explicit: 'agy-cli', env: forceApiEnv, settings: {} }), 'agy-cli');
    assert.equal(resolveActorRuntimeMode({ id: 'w-del', kind: 'worker', model: 'delegate:agy/gemini-4-neon' }, { explicit: 'agy-cli', env: { LEAF_TEST_FORCE_DRIVER: 'agy-cli' }, settings: {} }), 'api');
    assert.equal(resolveActorRuntimeMode({ id: 'w-api', kind: 'worker', model: 'api:openai/gpt-5' }, { explicit: 'codex-cli', env: { LEAF_TEST_FORCE_DRIVER: 'codex-cli' }, settings: {} }), 'api');
    assert.equal(resolveActorRuntimeMode({ id: 'w-invalid', kind: 'worker', model: 'agy-cli/gemini-4-neon' }, { env: { LEAF_TEST_FORCE_DRIVER: 'not-a-real-mode', LEAF_MODEL_PROVIDER: 'gemini' }, settings: {} }), 'agy-cli');
  });

  it('resolves real CLI drivers under LEAF_MODEL_PROVIDER=mock and stamps resolved driverId in messages_meta', async () => {
    const mockEnv: NodeJS.ProcessEnv = { LEAF_MODEL_PROVIDER: 'mock' };
    const reg = createRunnerHarnessRegistry(mockEnv);

    const bareMode = resolveActorRuntimeMode({ id: 'agent1', kind: 'root', model: 'gemini-4-neon' }, { settings: { rootRuntime: 'agy-cli' }, env: mockEnv });
    assert.equal(bareMode, 'agy-cli');
    const bareTarget = resolveNativeHarnessTarget({ runtimeMode: bareMode, resolvedModelRaw: 'gemini-4-neon', harnessRegistry: reg, env: mockEnv });
    assert.equal(bareTarget.rawCli, 'agy');
    assert.equal(bareTarget.driverId, 'oar-agy');
    assert.equal(reg.require({ ...(bareTarget.driverId ? { driverId: bareTarget.driverId } : {}), model: 'gemini-4-neon', env: mockEnv }).id, 'oar-agy');

    for (const [model, expectedDriverId] of [
      ['agy-cli/gemini-4-neon', 'oar-agy'],
      ['agy/gemini-4-neon', 'oar-agy'],
      ['agy-stream-json/gemini-4-neon', 'agy-stream-json'],
      ['codex/gpt-5', 'oar-codex'],
      ['claude/claude-opus-4-6', 'oar-claude'],
      ['opencode/gpt-5', 'oar-opencode'],
    ] as const) {
      const mode = resolveActorRuntimeMode({ id: 'coord-1', kind: 'project', model }, { settings: {}, env: mockEnv });
      const target = resolveNativeHarnessTarget({ runtimeMode: mode, resolvedModelRaw: model, harnessRegistry: reg, env: mockEnv });
      assert.equal(reg.require({ ...(target.driverId ? { driverId: target.driverId } : {}), model, env: mockEnv }).id, expectedDriverId);
    }

    const env = await createKernelWithClient('leaf-mode-driverid-', { idleSweepIntervalMs: 0 });
    try {
      const mockBin = path.join(env.dir, 'fake-agy.mjs');
      fs.writeFileSync(
        mockBin,
        [
          '#!/usr/bin/env node',
          'import readline from "node:readline";',
          'const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\\n");',
          'const rl = readline.createInterface({ input: process.stdin });',
          'rl.on("line", (line) => {',
          '  if (!line.trim()) return;',
          '  const msg = JSON.parse(line);',
          '  if (msg.method === "initialize") {',
          '    send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } });',
          '  } else if (msg.method === "session/new") {',
          '    send({ id: msg.id, result: { sessionId: "sid-drv-1", configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] }] } });',
          '  } else if (msg.method === "session/set_config_option") {',
          '    const configOptions = [{ id: "model", name: "Model", type: "select", currentValue: msg.params.value, options: [{ value: msg.params.value, name: msg.params.value }] }];',
          '    send({ method: "session/update", params: { sessionId: "sid-drv-1", update: { sessionUpdate: "config_option_update", configOptions } } });',
          '    send({ id: msg.id, result: { configOptions } });',
          '  } else if (msg.method === "session/prompt") {',
          '    send({ method: "session/update", params: { sessionId: "sid-drv-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } } });',
          '    send({ id: msg.id, result: { stopReason: "end_turn" } });',
          '  }',
          '});',
        ].join('\n'),
        { mode: 0o755 },
      );

      await env.kClient.request({ op: 'actor.upsert', actor: { id: 'drv-actor', kind: 'worker', name: 'DrvActor', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: env.dir } });
      await env.kClient.request({ op: 'inbox.post', message: { targetActorId: 'drv-actor', senderId: 'user', kind: 'user', payload: { text: 'hello harness' } } });
      const r1 = await runTurnLoop({
        dbPath: env.dbPath, tracesDir: env.tracesDir, socketPath: env.sockPath,
        actorId: 'drv-actor', sessionId: 'drv-sess-1',
        harnessRegistry: createRunnerHarnessRegistry({ LEAF_AGY_BIN: mockBin, LEAF_MODEL_PROVIDER: 'mock' }),
      });
      assert.equal(r1.status, 'completed');

      await env.kClient.request({ op: 'inbox.post', message: { targetActorId: 'drv-actor', senderId: 'user', kind: 'user', payload: { text: 'hello executor' } } });
      const r2 = await runTurnLoop({
        dbPath: env.dbPath, tracesDir: env.tracesDir, socketPath: env.sockPath,
        actorId: 'drv-actor', sessionId: 'drv-sess-2',
        agyCliExecutor: async (req) => (req.onEvent({ type: 'result', text: 'exec-ok' }), { exitCode: 0, stderr: '', durationMs: 5 }),
      });
      assert.equal(r2.status, 'completed');

      const msgs = env.store.messages.listByActor('drv-actor');
      assert.equal(msgs.find((m) => m.id === 'msg:drv-sess-1:a1')?.meta?.driverId, 'oar-agy');
      assert.equal(msgs.find((m) => m.id === 'msg:drv-sess-2:a1')?.meta?.driverId, 'agy-cli-executor');
    } finally {
      await env.cleanup();
    }
  });
});

describe('Reasoning effort whitelist, per-model probe menus & API/CLI end-to-end wiring', () => {
  it('normalizes effort values, enforces explicit > settings.json > env precedence, and omits --effort for "none"', () => {
    for (const [raw, expected] of [
      ['none', 'none'], ['  NONE ', 'none'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max'], ['persistent', 'persistent'],
      ['', undefined], ['turbo', undefined], [null, undefined], [42, undefined],
    ] as const) {
      assert.equal(normalizeAgyEffort(raw), expected);
    }
    for (const [raw, expected] of [
      ['none', 'none'], ['off', 'off'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max'], ['persistent', undefined], ['bogus', undefined],
    ] as const) {
      assert.equal(normalizeReasoningEffort(raw), expected);
    }

    withTmpDirSync('leaf-effort-prec-', (tmpDir) => {
      const settingsPath = path.join(tmpDir, 'settings.json');
      fs.writeFileSync(settingsPath, JSON.stringify({ reasoningEffort: 'none' }));
      assert.equal(resolveApiReasoningEffort({ settingsPath, env: { LEAF_REASONING_EFFORT: 'high' } }), 'none');
      assert.equal(resolveApiReasoningEffort({ explicit: 'low', settingsPath, env: { LEAF_REASONING_EFFORT: 'high' } }), 'low');
      fs.writeFileSync(settingsPath, JSON.stringify({ reasoningEffort: 'invalid-val' }));
      assert.equal(resolveApiReasoningEffort({ settingsPath, env: { LEAF_REASONING_EFFORT: 'high' } }), 'high');
      fs.writeFileSync(settingsPath, JSON.stringify({}));
      assert.equal(resolveApiReasoningEffort({ settingsPath, env: {} }), undefined);
    });

    assert.equal(buildAgyCliArgs({ model: 'gemini-4-neon', effort: 'none' }).includes('--effort'), false);
    assert.equal(buildHarnessAgyCliArgs({ baseArgs: ['--output-format', 'stream-json'], model: 'gemini-4-neon', effort: 'none' }).includes('--effort'), false);
    const customNeonHigh = buildHarnessAgyCliArgs({ baseArgs: ['--output-format', 'stream-json'], model: 'gemini-4-neon', effort: 'high' });
    assert.equal(customNeonHigh[customNeonHigh.indexOf('--effort') + 1], 'high');
    const customPinnedHigh = buildHarnessAgyCliArgs({ baseArgs: ['--output-format', 'stream-json'], model: 'gemini-4-neon-high', effort: 'high' });
    assert.equal(customPinnedHigh.includes('--effort'), false);
    const customNoEffort = buildHarnessAgyCliArgs({ baseArgs: ['--output-format', 'stream-json'], model: 'gemini-pro-orchestrator', effort: 'high' });
    assert.equal(customNoEffort.includes('--effort'), false);
  });

  it('resolves harness effort against target model menus, omits unsupported modes, and invalidates probe cache on binary change', () => {
    const resolveStatic = (cli: string, model: string, effort = 'max') =>
      resolveHarnessEffort(cli, model, effort, process.cwd(), { PATH: '', LEAF_CLI_PROBE_CACHE_PATH: os.devNull });
    assert.equal(resolveStatic('agy', 'gemini-4-neon'), 'xhigh');
    assert.equal(resolveStatic('agy', 'gemini-4-neon-high'), undefined);
    assert.equal(resolveStatic('agy', 'gemini-pro-orchestrator'), undefined);
    assert.equal(resolveStatic('agy', 'gemini-4-neon', 'none'), undefined);
    assert.equal(resolveStatic('claude', 'claude-haiku-4-5'), undefined);
    assert.equal(resolveStatic('codex', 'o3-mini'), 'high');
    assert.equal(resolveStatic('codex', 'gpt-5.4'), 'max');
    assert.equal(resolveStatic('codex', 'gpt-5.4', 'persistent'), 'persistent');
    assert.equal(resolveStatic('claude', 'opus'), 'max');
    assert.equal(resolveStatic('agy', 'claude-opus-4-6'), 'max');
    assert.equal(resolveStatic('api', 'api:gpt-5.4'), 'xhigh');
    assert.equal(resolveStatic('api', 'llama3.2:latest'), undefined);
    assert.equal(resolveStatic('api', 'gemini-3-pro', 'minimal'), 'low');
    assert.equal(resolveStatic('api', 'claude-opus-4-6'), 'max');
    assert.equal(resolveStatic('devin', 'unknown'), undefined);

    withTmpDirSync('leaf-effort-probe-', (cwd) => {
      const env = { PATH: cwd, LEAF_CLI_PROBE_CACHE_PATH: path.join(cwd, 'probe.json') };
      const binaryPath = path.join(cwd, process.platform === 'win32' ? 'codex.exe' : 'codex');
      fs.writeFileSync(binaryPath, 'test', { mode: 0o755 });
      const data = {
        defaultModel: 'gpt-6',
        models: [
          { id: 'gpt-6', effortLevels: ['high', 'max'] },
          { id: 'gpt-6-mini', effortLevels: ['low', 'medium'] },
          { id: 'gpt-5', effortLevels: [] },
        ],
      };
      assert.ok(writeCliProbeDiskCache({ cliId: 'cli-codex', cwd, binaryPath, env, data }).written);
      const resolve = (id: string) => resolveHarnessEffort('codex', id, 'max', cwd, env);
      assert.equal(resolve(''), 'max');
      assert.equal(resolve('gpt-6-mini'), 'medium');
      assert.equal(resolve('gpt-5'), undefined);
      assert.equal(resolveHarnessEffort('codex', 'gpt-6-mini', 'max', path.join(cwd, 'worktree'), env), 'medium');
      fs.appendFileSync(binaryPath, '-updated');
      assert.equal(resolve('gpt-6-mini'), 'max');
    });
  });

  it('forwards settings.reasoningEffort (including "none") through runTurnLoop API/pi-ai, native agy-cli, and ApiHarnessDriver', async () => {
    const env = await createKernelWithClient('leaf-effort-loop-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
    const settingsPath = path.join(env.dir, 'settings.json');
    try {
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root-api', kind: 'root', name: 'Root API', status: 'idle', model: 'api:gemini/gemini-2.5-pro', workDir: env.dir, budgetCents: 10_000 },
      });

      const seenRequests: ModelRequest[] = [];
      const capturingProvider: ModelProvider = {
        kind: 'gemini',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          seenRequests.push(req);
          return { text: `ack-${seenRequests.length}`, toolCalls: [], usage: { inputTokens: 100, outputTokens: 20, costCents: 1 }, stopReason: 'stop' };
        },
      };

      const runApiTurn = async (sessionId: string, text: string, settings: Record<string, unknown>, provider: ModelProvider, turnEnv: NodeJS.ProcessEnv = {}) => {
        fs.writeFileSync(settingsPath, JSON.stringify(settings));
        await env.kClient.request({ op: 'inbox.post', message: { targetActorId: 'root-api', senderId: 'user', kind: 'user', payload: { text } } });
        const res = await runTurnLoop({ dbPath: env.dbPath, tracesDir: env.tracesDir, socketPath: env.sockPath, actorId: 'root-api', sessionId, settingsPath, provider, env: turnEnv });
        assert.equal(res.status, 'completed');
      };

      const binaryPath = path.join(env.dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
      fs.writeFileSync(binaryPath, 'test', { mode: 0o755 });
      const cliEnv = { PATH: env.dir, LEAF_DATA_DIR: env.dir };
      assert.ok(writeCliProbeDiskCache({
        cliId: 'cli-codex', binaryPath, cwd: env.dir, env: cliEnv,
        data: { authState: 'authenticated', defaultModel: 'gpt-5.4' },
      }).written);
      await runApiTurn('sess-api-1', 'turn 1 high', { rootRuntime: 'api', reasoningEffort: 'high' }, capturingProvider, cliEnv);
      assert.match(JSON.stringify(seenRequests[0]!.messages), /<runtime id=\\"codex/);
      assert.doesNotMatch(seenRequests[0]!.system, /gpt-5\.4/);
      assert.equal(seenRequests.at(-1)?.reasoningEffort, 'high');

      await runApiTurn('sess-api-2', 'turn 2 none', { rootRuntime: 'api', reasoningEffort: 'none' }, capturingProvider, { LEAF_REASONING_EFFORT: 'high' });
      assert.equal(seenRequests.at(-1)?.reasoningEffort, 'none');

      await runApiTurn('sess-api-3', 'turn 3 default', { rootRuntime: 'api' }, capturingProvider);
      assert.equal('reasoningEffort' in seenRequests.at(-1)!, false);

      const piStreamCalls: Array<{ options: Record<string, unknown> }> = [];
      const fakePiAiRuntime: PiAiRuntime = {
        normalizeContext: (ctx) => ctx,
        loadApi: async () => ({
          stream: (_model, _ctx, options) => {
            piStreamCalls.push({ options: options ?? {} });
            return {
              async *[Symbol.asyncIterator]() { yield { type: 'text_delta', delta: 'fast' }; },
              async result() { return { content: [{ type: 'text', text: 'fast' }], usage: { input: 100, output: 15, cacheRead: 0, cacheWrite: 0 }, stopReason: 'stop' }; },
            };
          },
        }),
      };
      const geminiProvider = createModelProvider({ kind: 'gemini', apiKey: 'test-key', env: {}, retry: false, piAiRuntime: fakePiAiRuntime });

      await runApiTurn('sess-api-4', 'turn 4 gemini none', { rootRuntime: 'api', reasoningEffort: 'none' }, geminiProvider);
      assert.deepEqual(piStreamCalls.at(-1)?.options.thinking, { enabled: true, budgetTokens: 128 });

      await runApiTurn('sess-api-5', 'turn 5 gemini high', { rootRuntime: 'api', reasoningEffort: 'high' }, geminiProvider);
      assert.deepEqual(piStreamCalls.at(-1)?.options.thinking, { enabled: true, budgetTokens: 16384 });

      // Native agy-cli path honors settings reasoningEffort="none" over LEAF_AGY_EFFORT without passing --effort
      fs.writeFileSync(settingsPath, JSON.stringify({ rootRuntime: 'agy-cli', reasoningEffort: 'none' }));
      await env.kClient.request({
        op: 'actor.upsert',
        actor: { id: 'root-cli', kind: 'root', name: 'Root CLI', status: 'idle', model: 'agy-cli/gemini-4-neon', workDir: env.dir, budgetCents: 10_000 },
      });
      await env.kClient.request({ op: 'inbox.post', message: { targetActorId: 'root-cli', senderId: 'user', kind: 'user', payload: { text: 'hello' } } });
      const seenExecs: AgyCliExecRequest[] = [];
      const fakeExecutor: AgyCliProcessExecutor = async (req) => {
        seenExecs.push(req);
        req.onEvent({ type: 'session', sessionId: 'agy-none-sess-1', ts: Date.now() });
        req.onEvent({ type: 'result', sessionId: 'agy-none-sess-1', text: 'done', usage: { inputTokens: 50, outputTokens: 10, costCents: 1 }, ts: Date.now() });
        return { exitCode: 0, signal: null, timedOut: false, aborted: false, stderr: '', durationMs: 10 };
      };
      const cliSummary = await runTurnLoop({
        dbPath: env.dbPath, tracesDir: env.tracesDir, socketPath: env.sockPath,
        actorId: 'root-cli', sessionId: 'sess-cli-none', settingsPath, agyCliExecutor: fakeExecutor,
        env: { ...cliEnv, LEAF_AGY_EFFORT: 'high' },
      });
      assert.equal(cliSummary.status, 'completed');
      assert.equal(seenExecs.length, 1);
      assert.match(JSON.parse(seenExecs[0]!.stdin!).message.content, /<runtime id="codex"/);
      assert.equal(seenExecs[0]!.args.includes('--effort'), false);

      // ApiHarnessDriver forwards effort="none" and omits non-API effort="persistent"
      const driverSeen: ModelRequest[] = [];
      const driverProvider: ModelProvider = {
        kind: 'gemini',
        async generate(req: ModelRequest): Promise<ModelResponse> {
          driverSeen.push(req);
          return { text: 'ok', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5, costCents: 1 }, stopReason: 'stop' };
        },
      };
      for (const [effort, inputId] of [['none', 'p1'], ['persistent', 'p2']] as const) {
        const sess = await createApiHarnessSession({ cwd: process.cwd(), model: 'api:gemini/gemini-2.5-pro', effort, provider: driverProvider });
        const done = new Promise<void>((resolve) => {
          const unsub = sess.events((ev) => { if (ev.type === 'turn_ended') { unsub(); resolve(); } });
        });
        await sess.prompt({ inputId, text: 'hi' });
        await done;
        await sess.dispose();
      }
      assert.equal(driverSeen[0]?.reasoningEffort, 'none');
      assert.equal('reasoningEffort' in driverSeen[1]!, false);
    } finally {
      await env.cleanup();
    }
  });
});

it('invalidates all standalone worktree probes on confirmed login failure', async () => {
  const k = await createKernelWithClient('leaf-standalone-401-', { groupCommitMs: 1, idleSweepIntervalMs: 0 });
  try {
    const env = { PATH: k.dir, LEAF_DATA_DIR: k.dir };
    const binaryPath = path.join(k.dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
    fs.writeFileSync(binaryPath, 'native', { mode: 0o755 });
    const opts = { cliId: 'cli-antigravity', binaryPath, env, data: { authState: 'authenticated' } };
    for (const cwd of [k.dir, 'other-worktree']) assert.ok(writeCliProbeDiskCache({ ...opts, cwd }).written);
    await k.kClient.request({ op: 'actor.upsert', actor: {
      id: 'root', kind: 'root', name: 'Root', status: 'idle', model: 'agy/gemini-4-neon', workDir: k.dir,
    } });
    await k.kClient.request({ op: 'inbox.post', message: {
      targetActorId: 'root', senderId: 'user', kind: 'user', payload: { text: 'hello' },
    } });
    const summary = await runTurnLoop({
      dbPath: k.dbPath, tracesDir: k.tracesDir, socketPath: k.sockPath, actorId: 'root',
      sessionId: 'test-401', env, retryMaxAttempts: 1,
      agyCliExecutor: async () => ({ exitCode: 1, stderr: 'HTTP 401 Unauthorized: invalidated oauth token', durationMs: 1 }),
    });
    assert.notEqual(summary.status, 'completed');
    assert.equal(readCliProbeDiskCache({ ...opts, cwd: k.dir, allowOtherCwds: true }).hit, false);
  } finally {
    await k.cleanup();
  }
});

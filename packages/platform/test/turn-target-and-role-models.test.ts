import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  PolicyError,
  RELEASE_CANARY_ACTOR_ID,
  areEngineKeysEquivalent,
  canonicalCliEngineAliases,
  clampSandboxModeWithRolePolicy,
  extractApiModelFromDelegatePrefix,
  formatApiWorkerModel,
  isDefaultWorkerModel,
  inspectConfiguredApiProviders,
  normalizeCanonicalEngineKey,
  selectDelegateTarget,
  parseApiTargetSpec,
  parseCliPrefixFromModel,
  parseTestForceDriver,
  resolveActorCanonicalEngineKey,
  resolveActorRoleModelPolicy,
  resolveCurrentReleaseSha,
  resolveDelegateModelFromRolePolicy,
  resolveRoleModelPolicy,
  resolveTurnExecutionPlan,
  stripApiModelPrefix,
  stripCliModelPrefix,
  validateDelegateModelSyntax,
  validatePolicyDocument,
  type LeafRuntimePolicy,
} from '../src/index.ts';
import { turnBillingMode } from '../src/turn-target.ts';
import { useTempDirs } from './helpers/tmp.ts';

describe('turn-target-and-role-models (@leaf/platform): Turn-Target SSoT, roleModels precedence, delegate routing, and billing mode', () => {
  const { makeTempDir } = useTempDirs('leaf-turn-target-');

  it('binds a desktop root without a model to the selected CLI before old role and default policies', () => {
    const actor = { id: 'agent1', kind: 'root', model: null };
    const settings = { onboardingCompleted: true, rootRuntime: 'agy-cli', 'desktop.imports': { codingCliIds: ['cli-antigravity'] } };
    const policy = validatePolicyDocument({
      schemaVersion: 1, defaultModel: 'claude-cli/default',
      roleModels: { coordinator: { model: 'codex-cli/default', sandboxMode: 'read_only' } },
    });
    const plan = resolveTurnExecutionPlan({ actor, policy, settings, resolvedModel: policy.defaultModel, env: {} });
    assert.equal(plan.rawCli, 'agy');
    assert.equal(plan.strippedModel, undefined);
    assert.equal(plan.sandboxMode, 'read_only');
    for (const prefix of ['agy-cli', 'codex-cli', 'claude-cli', 'opencode', 'devin', 'kimi', 'pi']) {
      const model = prefix + '/default';
      assert.equal(stripCliModelPrefix(model), undefined);
      assert.equal(resolveTurnExecutionPlan({ actor: { ...actor, model }, env: {} }).strippedModel, undefined);
    }
  });

  it('keeps inherited harness models on their CLI even with a previous active API provider', () => {
    const settings = { rootRuntime: 'harness', activeProviderKind: 'openai', 'model.root': 'claude-sonnet-4-5' };
    const target = (overrides = {}) => selectDelegateTarget({
      requestedCli: 'auto', settings: { ...settings, ...overrides },
      runtimePolicy: validatePolicyDocument({ schemaVersion: 1 }),
      getApiInfo: () => inspectConfiguredApiProviders({}, { OPENAI_API_KEY: 'test' }),
      getActorModel: () => null, detectCli: () => null,
    }).actorModel;
    assert.equal(target(), 'delegate:claude/claude-sonnet-4-5');
    assert.equal(target({ worker: 'o3-mini' }), 'delegate:codex/o3-mini');
    assert.equal(target({ projectRuntime: 'api', worker: 'gpt-5' }), 'api:openai/gpt-5');
    const actor = { id: 'root', kind: 'root', model: null };
    const restored = resolveTurnExecutionPlan({ actor, settings: { ...settings, onboardingCompleted: true }, env: {} });
    assert.equal(restored.engine, 'pool:claude');
    assert.equal(restored.strippedModel, 'claude-sonnet-4-5');
  });

  it('preserves vendor IDs on custom delegates and canonicalizes official Google targets', () => {
    const target = (requestedCli: string, explicitModel: string, activeProviderKind?: string) =>
      selectDelegateTarget({
        requestedCli, explicitModel, settings: { activeProviderKind },
        runtimePolicy: validatePolicyDocument({ schemaVersion: 1 }),
        getApiInfo: () => inspectConfiguredApiProviders({
          defaultProvider: 'custom', providers: { custom: { apiKey: 'test-relay' } },
        }, {}),
        getActorModel: () => null, detectCli: () => null,
      }).actorModel;
    for (const model of ['google/gemini-2.5-pro', 'anthropic/claude-sonnet-4', 'openai/gpt-4.1']) {
      for (const cli of ['auto', 'api', 'custom']) {
        const actor = target(cli, model, 'custom');
        assert.equal(actor, `api:custom/${model}`);
        assert.equal(stripApiModelPrefix(actor, 'custom'), model);
      }
    }
    assert.equal(target('auto', 'google/gemini-2.5-pro'), 'api:custom/google/gemini-2.5-pro');
    assert.equal(target('auto', 'google/gemini-2.5-pro', 'gemini'), 'api:gemini/gemini-2.5-pro');
  });

  it('exports RELEASE_CANARY_ACTOR_ID and resolves release SHA from env, release path, or dev fallback', () => {
    assert.equal(RELEASE_CANARY_ACTOR_ID, '__leaf_release_canary__');
    assert.equal(resolveCurrentReleaseSha({ LEAF_RELEASE_SHA: 'abc1234' }), 'abc1234');

    const tmp = makeTempDir('leaf-turn-sha-');
    const releaseSubdir = path.join(tmp, 'releases', '20261213-deadbeef', 'packages');
    fs.mkdirSync(releaseSubdir, { recursive: true });
    // Explicit cwd always resolves that candidate/checkout deterministically even when /opt/leaf/current exists
    assert.equal(resolveCurrentReleaseSha({}, releaseSubdir), '20261213-deadbeef');
    assert.equal(resolveCurrentReleaseSha({}, tmp), 'dev');
  });

  it('never lets LEAF_MODEL_PROVIDER hijack explicit CLI prefixes, api:* models, or settings.json native runtimes', () => {
    const cliModels: ReadonlyArray<{ model: string; cli: string; runtimeMode: string; stripped?: string }> = [
      { model: 'agy/gemini-4-neon', cli: 'agy', runtimeMode: 'agy-cli', stripped: 'gemini-4-neon' },
      { model: 'agy-cli/gemini-4-carbon-high', cli: 'agy', runtimeMode: 'agy-cli', stripped: 'gemini-4-carbon-high' },
      { model: 'oar-agy/gemini-4-neon', cli: 'agy', runtimeMode: 'agy-cli', stripped: 'gemini-4-neon' },
      { model: 'codex/gpt-5.4', cli: 'codex', runtimeMode: 'codex-cli', stripped: 'gpt-5.4' },
      { model: 'codex-cli/gpt-5.4', cli: 'codex', runtimeMode: 'codex-cli', stripped: 'gpt-5.4' },
      { model: 'codex-exec/gpt-5.4', cli: 'codex', runtimeMode: 'codex-cli', stripped: 'gpt-5.4' },
      { model: 'oar-codex/gpt-5.4', cli: 'codex', runtimeMode: 'codex-cli', stripped: 'gpt-5.4' },
      { model: 'claude/claude-opus-4-6', cli: 'claude', runtimeMode: 'claude-cli', stripped: 'claude-opus-4-6' },
      { model: 'claude-cli/claude-opus-4-6', cli: 'claude', runtimeMode: 'claude-cli', stripped: 'claude-opus-4-6' },
      { model: 'claude-code/claude-opus-4-6', cli: 'claude', runtimeMode: 'claude-cli', stripped: 'claude-opus-4-6' },
      { model: 'oar-claude/claude-opus-4-6', cli: 'claude', runtimeMode: 'claude-cli', stripped: 'claude-opus-4-6' },
      { model: 'opencode/gpt-5', cli: 'opencode', runtimeMode: 'opencode', stripped: 'gpt-5' },
      { model: 'opencode-acp/gpt-5', cli: 'opencode', runtimeMode: 'opencode', stripped: 'gpt-5' },
      { model: 'oar-opencode/gpt-5', cli: 'opencode', runtimeMode: 'opencode', stripped: 'gpt-5' },
    ];

    for (const env of [{ LEAF_MODEL_PROVIDER: 'gemini' }, { LEAF_MODEL_PROVIDER: 'mock' }, { LEAF_MODEL_PROVIDER: 'custom' }]) {
      for (const tc of cliModels) {
        const plan = resolveTurnExecutionPlan({
          actor: { id: 'agent1', kind: 'root', model: tc.model },
          env,
          settings: {},
        });
        assert.equal(plan.transport, 'native-cli', `${tc.model} with ${JSON.stringify(env)}`);
        assert.equal(plan.rawCli, tc.cli);
        assert.equal(plan.runtimeMode, tc.runtimeMode);
        assert.equal(plan.engine, `pool:${tc.cli}`);
        assert.equal(plan.strippedModel, tc.stripped);
        assert.equal(stripCliModelPrefix(tc.model), tc.stripped);
      }
    }

    // settings.json rootRuntime/projectRuntime beats LEAF_MODEL_PROVIDER=gemini and mock
    for (const env of [{ LEAF_MODEL_PROVIDER: 'gemini' }, { LEAF_MODEL_PROVIDER: 'mock' }]) {
      const rootPlan = resolveTurnExecutionPlan({
        actor: { id: 'agent1', kind: 'root', model: 'gemini-4-neon' },
        settings: { rootRuntime: 'agy-cli' },
        env,
      });
      assert.equal(rootPlan.transport, 'native-cli');
      assert.equal(rootPlan.rawCli, 'agy');
      assert.equal(rootPlan.runtimeMode, 'agy-cli');
    }

    // LEAF_MODEL_PROVIDER=mock does NOT override explicit api:* model vendor
    const apiPlanWithMockEnv = resolveTurnExecutionPlan({
      actor: { id: 'actor-1', kind: 'worker', model: 'api:openai/gpt-5' },
      env: { LEAF_MODEL_PROVIDER: 'mock' },
    });
    assert.equal(apiPlanWithMockEnv.transport, 'http-api');
    assert.equal(apiPlanWithMockEnv.engine, 'api:openai');
    assert.equal(apiPlanWithMockEnv.apiProviderHint, 'openai');

    const bareApiPlanWithMockEnv = resolveTurnExecutionPlan({
      actor: { id: 'actor-2', kind: 'worker', model: 'api:gpt-5' },
      env: { LEAF_MODEL_PROVIDER: 'mock' },
    });
    assert.equal(bareApiPlanWithMockEnv.transport, 'http-api');
    assert.equal(bareApiPlanWithMockEnv.engine, 'api');
    assert.equal(bareApiPlanWithMockEnv.apiProviderHint, undefined);

    const apiPlanWithRealOverride = resolveTurnExecutionPlan({
      actor: { id: 'actor-3', kind: 'worker', model: 'api:openai/gpt-5' },
      env: { LEAF_MODEL_PROVIDER: 'anthropic' },
    });
    assert.equal(apiPlanWithRealOverride.engine, 'api:anthropic');
    assert.equal(apiPlanWithRealOverride.apiProviderHint, 'anthropic');

    // Bare API models are NOT misparsed as CLI prefixes
    assert.equal(parseCliPrefixFromModel('claude-opus-4-6'), null);
    assert.equal(parseCliPrefixFromModel('gemini-4-neon'), null);
    assert.equal(parseCliPrefixFromModel('openai/gpt-5'), null);
  });

  it('honors LEAF_TEST_FORCE_DRIVER cleanly and keeps bare non-CLI LEAF_MODEL_PROVIDER=mock fallback', () => {
    assert.deepEqual(parseTestForceDriver('mock'), { kind: 'mock', driverId: 'mock' });
    assert.deepEqual(parseTestForceDriver('api:custom'), { kind: 'api', apiProviderHint: 'custom' });
    assert.deepEqual(parseTestForceDriver('agy-cli'), { kind: 'cli', cli: 'agy', driverId: 'oar-agy' });
    assert.deepEqual(parseTestForceDriver('agy-stream-json'), { kind: 'cli', cli: 'agy', driverId: 'agy-stream-json' });
    assert.deepEqual(parseCliPrefixFromModel('agy/gemini-4-neon'), {
      cli: 'agy', matchedPrefix: 'agy', strippedModel: 'gemini-4-neon', preferredDriverId: 'oar-agy',
    });
    assert.deepEqual(parseCliPrefixFromModel('agy-stream-json/gemini-4-neon'), {
      cli: 'agy', matchedPrefix: 'agy-stream-json', strippedModel: 'gemini-4-neon', preferredDriverId: 'agy-stream-json',
    });

    const forcedMock = resolveTurnExecutionPlan({
      actor: { id: 'agent1', kind: 'root', model: 'agy-cli/gemini-4-neon' },
      env: { LEAF_TEST_FORCE_DRIVER: 'mock' },
    });
    assert.equal(forcedMock.transport, 'in-process-mock');
    assert.equal(forcedMock.forcedByTestEnv, true);

    const forcedApi = resolveTurnExecutionPlan({
      actor: { id: 'agent1', kind: 'root', model: 'agy-cli/gemini-4-neon' },
      env: { LEAF_TEST_FORCE_DRIVER: 'api:custom' },
    });
    assert.equal(forcedApi.transport, 'http-api');
    assert.equal(forcedApi.apiProviderHint, 'custom');
    assert.equal(forcedApi.forcedByTestEnv, true);

    const bareMockFallback = resolveTurnExecutionPlan({
      actor: { id: 'worker-1', kind: 'worker', model: 'gemini-4-neon' },
      settings: {},
      env: { LEAF_MODEL_PROVIDER: 'mock' },
    });
    assert.equal(bareMockFallback.transport, 'in-process-mock');
  });

  it('validates delegate:<cli>[/<model>] syntax and rejects malformed second colons', () => {
    assert.equal(validateDelegateModelSyntax('agy-cli/gemini-4-neon'), null);
    assert.deepEqual(validateDelegateModelSyntax('delegate:agy'), {
      ok: true,
      engine: 'agy',
      canonicalCli: 'agy',
    });
    assert.deepEqual(validateDelegateModelSyntax('delegate:codex/gpt-5.4'), {
      ok: true,
      engine: 'codex',
      model: 'gpt-5.4',
      canonicalCli: 'codex',
    });

    const badColon = validateDelegateModelSyntax('delegate:agy:foo');
    assert.equal(badColon?.ok, false);
    assert.match(badColon && !badColon.ok ? badColon.error : '', /unexpected ":"/i);

    const badEmpty = validateDelegateModelSyntax('delegate:');
    assert.equal(badEmpty?.ok, false);

    const badTrailingSlash = validateDelegateModelSyntax('delegate:agy/');
    assert.equal(badTrailingSlash?.ok, false);
  });

  it('preserves native-cli transport when modelMap maps explicit CLI prefix to bare alias and mirrors rootRuntime for RELEASE_CANARY_ACTOR_ID', () => {
    const mappedSame = resolveTurnExecutionPlan({
      actor: { id: 'worker-cli-1', kind: 'worker', model: 'agy-cli/gemini-4-neon' },
      resolvedModel: 'gemini-4-neon',
      settings: { rootRuntime: 'agy-cli', projectRuntime: 'agy-cli' },
      env: { LEAF_MODEL_PROVIDER: 'mock' },
    });
    assert.equal(mappedSame.transport, 'native-cli');
    assert.equal(mappedSame.runtimeMode, 'agy-cli');
    assert.equal(mappedSame.rawCli, 'agy');
    assert.equal(mappedSame.strippedModel, 'gemini-4-neon');

    const mappedRenamed = resolveTurnExecutionPlan({
      actor: { id: 'worker-cli-2', kind: 'worker', model: 'agy-cli/gemini-4-neon' },
      resolvedModel: 'gemini-4-carbon-high',
      settings: {},
      env: {},
    });
    assert.equal(mappedRenamed.transport, 'native-cli');
    assert.equal(mappedRenamed.runtimeMode, 'agy-cli');
    assert.equal(mappedRenamed.strippedModel, 'gemini-4-carbon-high');

    for (const mappedMock of ['mock', 'mock/test']) {
      assert.equal(
        resolveTurnExecutionPlan({
          actor: { id: 'agent1', kind: 'root', model: 'agy-cli/gemini-4-neon' },
          resolvedModel: mappedMock,
          settings: { rootRuntime: 'agy-cli' },
          env: {},
        }).transport,
        'in-process-mock',
      );
      assert.equal(
        resolveTurnExecutionPlan({
          actor: { id: '__leaf_release_canary__', kind: 'worker', model: 'agy-cli/gemini-4-neon' },
          resolvedModel: mappedMock,
          settings: { rootRuntime: 'agy-cli' },
          env: {},
        }).transport,
        'in-process-mock',
      );
    }

    assert.equal(
      resolveTurnExecutionPlan({
        actor: { id: 'agent1', kind: 'root', model: null },
        resolvedModel: 'mock/leaf-agent',
        settings: { rootRuntime: 'agy-cli' },
        env: {},
      }).transport,
      'native-cli',
    );
    assert.equal(
      resolveTurnExecutionPlan({
        actor: { id: 'w-api', kind: 'worker', model: 'agy-cli/gemini-4-neon' },
        resolvedModel: 'api:openai/gpt-5',
        settings: { rootRuntime: 'agy-cli' },
        env: {},
      }).transport,
      'http-api',
    );
    assert.equal(
      resolveTurnExecutionPlan({
        actor: { id: 'w-del', kind: 'worker', model: 'agy-cli/gemini-4-neon' },
        resolvedModel: 'delegate:codex/gpt-5',
        settings: { rootRuntime: 'agy-cli' },
        env: {},
      }).transport,
      'delegate-cli',
    );

    const cliToCli = resolveTurnExecutionPlan({
      actor: { id: 'w-cli-switch', kind: 'worker', model: 'oar-agy/gemini-4-neon' },
      resolvedModel: 'codex/gpt-5',
      settings: {},
      env: {},
    });
    assert.equal(cliToCli.transport, 'native-cli');
    assert.equal(cliToCli.rawCli, 'codex');
    assert.equal(cliToCli.driverId, undefined);
    assert.equal(cliToCli.strippedModel, 'gpt-5');

    const canaryBare = resolveTurnExecutionPlan({
      actor: { id: '__leaf_release_canary__', kind: 'worker', model: 'gemini-4-neon' },
      resolvedModel: 'gemini-4-neon',
      settings: { rootRuntime: 'agy-cli' },
      env: { LEAF_MODEL_PROVIDER: 'mock' },
    });
    assert.equal(canaryBare.transport, 'native-cli');
    assert.equal(canaryBare.runtimeMode, 'agy-cli');
    assert.equal(canaryBare.reason, 'settings_native_runtime');

    const canaryApi = resolveTurnExecutionPlan({
      actor: { id: '__leaf_release_canary__', kind: 'worker', model: 'gemini-4-neon' },
      resolvedModel: 'gemini-4-neon',
      settings: { rootRuntime: 'api' },
      env: {},
    });
    assert.equal(canaryApi.transport, 'http-api');
    assert.equal(canaryApi.runtimeMode, 'api');

    const canaryUnset = resolveTurnExecutionPlan({
      actor: { id: '__leaf_release_canary__', kind: 'worker', model: 'gemini-4-neon' },
      resolvedModel: 'gemini-4-neon',
      settings: {},
      env: {},
    });
    assert.equal(canaryUnset.transport, 'http-api');
    assert.equal(canaryUnset.runtimeMode, 'api');
  });

  it('validates actor-kind and semantic roles in policy.roleModels while keeping closed-schema rejections', () => {
    const doc = validatePolicyDocument({
      schemaVersion: 1,
      defaultModel: 'api:openai/gpt-4.1',
      roleModels: {
        root: { model: 'agy-cli/gemini-3-pro', effort: 'high', sandboxMode: 'full_access' },
        project: { model: 'claude/claude-sonnet-4-6', effort: 'medium', sandboxMode: 'workspace_write' },
        worker: { model: 'codex/gpt-5.3-codex', effort: 'high', sandboxMode: 'workspace_write' },
        reviewer: { model: 'claude/claude-opus-4-6', effort: 'xhigh', sandboxMode: 'read_only' },
        coder: { model: 'codex/gpt-5.3-codex', effort: 'high', sandboxMode: 'workspace_write' },
        coordinator: { model: 'agy-cli/gemini-3-pro', effort: 'medium' },
        ui: { model: 'agy-cli/gemini-3-pro', effort: 'low' },
        dream: { model: 'agy-cli/gemini-3-flash', effort: 'minimal', sandboxMode: 'read_only' },
      },
    });

    assert.equal(resolveRoleModelPolicy(doc, 'root')?.model, 'agy-cli/gemini-3-pro');
    assert.equal(resolveRoleModelPolicy(doc, 'project')?.model, 'claude/claude-sonnet-4-6');
    assert.equal(resolveRoleModelPolicy(doc, 'worker')?.model, 'codex/gpt-5.3-codex');
    assert.equal(resolveRoleModelPolicy(doc, 'reviewer')?.sandboxMode, 'read_only');
    assert.equal(resolveRoleModelPolicy(doc, 'dream')?.effort, 'minimal');

    assert.throws(
      () => validatePolicyDocument({ schemaVersion: 1, roleModels: { unknown_role: { model: 'codex/o3' } } }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SCHEMA_ERROR',
    );
  });

  it('resolves roleModels via resolveActorRoleModelPolicy with role fallbacks and merges partial fields', () => {
    const policy: LeafRuntimePolicy = validatePolicyDocument({
      schemaVersion: 1,
      roleModels: {
        coordinator: { model: 'agy-cli/gemini-3-pro', effort: 'medium' },
        worker: { model: 'codex/gpt-5.3-codex', sandboxMode: 'workspace_write' },
        reviewer: { sandboxMode: 'read_only', effort: 'xhigh' },
      },
    });

    assert.deepEqual(resolveActorRoleModelPolicy(policy, { id: 'agent1', kind: 'root' }), {
      role: 'coordinator',
      model: 'agy-cli/gemini-3-pro',
      effort: 'medium',
    });

    assert.deepEqual(resolveActorRoleModelPolicy(policy, { id: 'del-model-1', kind: 'worker' }, 'reviewer'), {
      role: 'reviewer',
      model: 'codex/gpt-5.3-codex',
      effort: 'xhigh',
      sandboxMode: 'read_only',
    });
  });

  it('resolveTurnExecutionPlan consumes roleModels with strict precedence and never relaxes read_only or lets LEAF_MODEL_PROVIDER hijack native CLI', () => {
    const policy: LeafRuntimePolicy = validatePolicyDocument({
      schemaVersion: 1,
      defaultModel: 'api:openai/gpt-4.1',
      roleModels: {
        root: { model: 'codex/gpt-5.3-codex', effort: 'high', sandboxMode: 'workspace_write' },
        reviewer: { model: 'claude/claude-opus-4-6', effort: 'xhigh', sandboxMode: 'read_only' },
        worker: { model: 'codex/gpt-5.3-codex', effort: 'medium', sandboxMode: 'workspace_write' },
      },
    });

    const rootPlan = resolveTurnExecutionPlan({
      actor: { id: 'agent1', kind: 'root', model: null },
      policy,
      env: { LEAF_MODEL_PROVIDER: 'openai' },
    });
    assert.equal(rootPlan.transport, 'native-cli');
    assert.equal(rootPlan.runtimeMode, 'codex-cli');
    assert.equal(rootPlan.rawCli, 'codex');
    assert.equal(rootPlan.strippedModel, 'gpt-5.3-codex');
    assert.equal(rootPlan.effort, 'high');
    assert.equal(rootPlan.sandboxMode, 'workspace_write');
    assert.equal(rootPlan.matchedPolicyRole, 'root');

    const actorOverridePlan = resolveTurnExecutionPlan({
      actor: { id: 'agent1', kind: 'root', model: 'agy-cli/gemini-3-pro' },
      policy,
      env: { LEAF_MODEL_PROVIDER: 'openai' },
    });
    assert.equal(actorOverridePlan.transport, 'native-cli');
    assert.equal(actorOverridePlan.runtimeMode, 'agy-cli');
    assert.equal(actorOverridePlan.strippedModel, 'gemini-3-pro');
    assert.equal(actorOverridePlan.effort, 'high');
    assert.equal(actorOverridePlan.sandboxMode, 'workspace_write');

    const reviewerClampedPlan = resolveTurnExecutionPlan({
      actor: { id: 'w-rev', kind: 'worker', model: 'codex/o3' },
      role: 'reviewer',
      explicitModel: 'agy-cli/gemini-3-pro',
      explicitEffort: 'low',
      explicitSandboxMode: 'full_access',
      policy,
      env: { LEAF_MODEL_PROVIDER: 'anthropic' },
    });
    assert.equal(reviewerClampedPlan.transport, 'native-cli');
    assert.equal(reviewerClampedPlan.runtimeMode, 'agy-cli');
    assert.equal(reviewerClampedPlan.strippedModel, 'gemini-3-pro');
    assert.equal(reviewerClampedPlan.effort, 'low');
    assert.equal(
      reviewerClampedPlan.sandboxMode,
      'read_only',
      'roleModels.reviewer.sandboxMode=read_only must NEVER be silently relaxed by explicit full_access',
    );
    assert.equal(reviewerClampedPlan.matchedPolicyRole, 'reviewer');

    assert.equal(clampSandboxModeWithRolePolicy('full_access', 'workspace_write'), 'full_access');
    assert.equal(clampSandboxModeWithRolePolicy('read_only', 'full_access'), 'read_only');
    assert.equal(clampSandboxModeWithRolePolicy('workspace_write', 'read_only'), 'read_only');

    const mockRolePolicy: LeafRuntimePolicy = validatePolicyDocument({
      schemaVersion: 1,
      roleModels: { root: { model: 'mock/role-test' } },
    });
    const mockRolePlan = resolveTurnExecutionPlan({
      actor: { id: 'agent1', kind: 'root', model: null },
      policy: mockRolePolicy,
      settings: { rootRuntime: 'agy-cli' },
      env: {},
    });
    assert.equal(mockRolePlan.transport, 'in-process-mock');
    assert.equal(mockRolePlan.driverId, 'mock');
    assert.equal(mockRolePlan.modelRaw, 'mock/role-test');
    assert.equal(mockRolePlan.reason, 'explicit_mock_model');

    const sentinelFallbackPlan = resolveTurnExecutionPlan({
      actor: { id: 'agent1', kind: 'root', model: null },
      resolvedModel: 'mock/leaf-agent',
      policy: validatePolicyDocument({ schemaVersion: 1 }),
      settings: { rootRuntime: 'agy-cli' },
      env: {},
    });
    assert.equal(sentinelFallbackPlan.transport, 'native-cli');
    assert.equal(sentinelFallbackPlan.runtimeMode, 'agy-cli');
  });

  it('recognizes setup worker defaults without treating every model from the same provider as a default', () => {
    const api = { rootRuntime: 'api', activeProviderKind: 'openai' };
    assert.equal(isDefaultWorkerModel('api:openai/gpt-6.2-sol', api), true);
    assert.equal(isDefaultWorkerModel('api:openai/gpt-4o-mini', api), false);
    assert.equal(isDefaultWorkerModel('api:openai/gpt-6.2-sol', { ...api, providerBaseUrl: 'https://relay.example' }), false);
    assert.equal(isDefaultWorkerModel('codex', {}, 'codex-cli/default'), true);
    assert.equal(isDefaultWorkerModel('codex/gpt-5', { rootRuntime: 'codex-cli', 'model.root': 'gpt-5' }), true);
    assert.equal(isDefaultWorkerModel('codex/gpt-5-mini', { rootRuntime: 'codex-cli', 'model.root': 'gpt-5' }), false);
  });

  it('resolveDelegateModelFromRolePolicy maps same-family, bare, and auto models without cross-CLI or API-vendor leakage', () => {
    assert.equal(resolveDelegateModelFromRolePolicy('codex/gpt-5.3-codex', 'codex'), 'gpt-5.3-codex');
    assert.equal(resolveDelegateModelFromRolePolicy('delegate:codex/gpt-5.3-codex', 'codex'), 'gpt-5.3-codex');
    assert.equal(resolveDelegateModelFromRolePolicy('gpt-5.3-codex', 'codex'), 'gpt-5.3-codex');
    assert.equal(resolveDelegateModelFromRolePolicy('claude-opus-4-6', 'claude'), 'claude-opus-4-6');
    assert.equal(resolveDelegateModelFromRolePolicy('gemini-3-pro', 'agy'), 'gemini-3-pro');
    assert.equal(resolveDelegateModelFromRolePolicy('claude/claude-opus-4-6', 'codex'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('api:openai/gpt-4.1', 'codex'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('mock/leaf-agent', 'codex'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('openai/gpt-5.4', 'claude'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('openai/gpt-5.4', 'codex'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('openai/gpt-5.4', 'agy'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('openai/gpt-5.4', 'auto'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('anthropic/claude-opus-4-6', 'codex'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('anthropic/claude-opus-4-6', 'claude'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('anthropic/claude-opus-4-6', 'auto'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('custom:foo', 'codex'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('claude-opus-4-6', 'codex'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('gemini-3-pro', 'codex'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('gpt-5.3-codex', 'claude'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('o3-mini', 'claude'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('gemini-3-pro', 'claude'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('claude/claude-opus-4-6', 'auto'), 'claude/claude-opus-4-6');
    assert.equal(resolveDelegateModelFromRolePolicy('delegate:codex/gpt-5.3-codex', 'auto'), 'codex/gpt-5.3-codex');
    assert.equal(resolveDelegateModelFromRolePolicy('gpt-5.3-codex', 'auto'), undefined);
  });

  it('strips /default sentinel on CLI role models and routes API/local delegate specs to http-api', () => {
    assert.equal(resolveDelegateModelFromRolePolicy('codex-cli/default', 'auto'), 'codex');
    assert.equal(resolveDelegateModelFromRolePolicy('codex-cli/default', 'codex'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('delegate:api', 'auto'), undefined);
    assert.equal(resolveDelegateModelFromRolePolicy('delegate:ollama/qwen3:8b', 'auto'), undefined);

    assert.deepEqual(parseApiTargetSpec('api'), { actorModel: 'api' });
    assert.deepEqual(parseApiTargetSpec('ollama/qwen3:8b'), {
      provider: 'custom',
      model: 'qwen3:8b',
      actorModel: 'api:custom/qwen3:8b',
    });
    assert.deepEqual(parseApiTargetSpec('api:openai/gpt-4o'), {
      provider: 'openai',
      model: 'gpt-4o',
      actorModel: 'api:openai/gpt-4o',
    });
    assert.equal(parseApiTargetSpec('codex/gpt-5.4'), null);

    assert.equal(extractApiModelFromDelegatePrefix('delegate:api'), 'api');
    assert.equal(extractApiModelFromDelegatePrefix('delegate:ollama/qwen3:8b'), 'api:custom/qwen3:8b');
    assert.equal(extractApiModelFromDelegatePrefix('delegate:openai/gpt-4o'), 'api:openai/gpt-4o');
    assert.equal(extractApiModelFromDelegatePrefix('delegate:codex/gpt-5.4'), null);
    assert.equal(formatApiWorkerModel('openai', 'openai/gpt-4o'), 'api:openai/gpt-4o');
    assert.equal(formatApiWorkerModel('custom', 'qwen3:8b'), 'api:custom/qwen3:8b');
    assert.equal(formatApiWorkerModel('custom', undefined), 'api:custom');

    const bareApiPlan = resolveTurnExecutionPlan({
      actor: { id: 'w-api', kind: 'worker', model: 'api' },
      settings: { rootRuntime: 'codex-cli' },
      env: {},
    });
    assert.equal(bareApiPlan.transport, 'http-api');
    assert.equal(bareApiPlan.runtimeMode, 'api');
  });

  it('turnBillingMode classifies subscription CLIs, explicit API key env overrides, local_free engines, and bare API vendors consistently', () => {
    const subscriptionTargets = [
      'agy',
      'agy-cli',
      'agy-cli/gemini-3-pro',
      'delegate:agy',
      'oar-agy',
      'gemini-cli',
      'gemini-cli/gemini-2.5-pro',
      'delegate:gemini-cli',
      'oar-gemini',
      'google-gemini-cli/gemini-4-neon',
      'kimi',
      'kimi-cli',
      'kimi-acp',
      'kimi-oar',
      'oar-kimi',
      'delegate:kimi',
      'devin',
      'devin-cli',
      'devin-acp',
      'devin-oar',
      'oar-devin',
      'delegate:devin',
      'opencode',
      'opencode-cli',
      'opencode-acp',
      'oar-opencode',
      'delegate:opencode',
      'pi',
      'pi-cli',
      'pi-rpc',
      'pi-oar',
      'oar-pi',
      'delegate:pi',
      'claude',
      'claude-cli',
      'claude-code',
      'codex',
      'codex-cli',
      'codex-exec',
      'codex-app-server',
    ];
    for (const target of subscriptionTargets) {
      assert.equal(
        turnBillingMode(target, {}),
        'subscription_estimated',
        `expected ${target} without API key to be subscription_estimated`,
      );
    }

    const billedCases: Array<{ target: string; env: NodeJS.ProcessEnv }> = [
      { target: 'agy-cli', env: { GEMINI_API_KEY: 'AI' + 'za-test' } },
      { target: 'agy', env: { GOOGLE_API_KEY: 'AI' + 'za-test' } },
      { target: 'gemini-cli', env: { GEMINI_API_KEY: 'AI' + 'za-test' } },
      { target: 'kimi', env: { KIMI_API_KEY: 'sk-kimi' } },
      { target: 'kimi-cli', env: { KIMI_MODEL_API_KEY: 'sk-kimi' } },
      { target: 'kimi', env: { MOONSHOT_API_KEY: 'sk-moonshot' } },
      { target: 'devin', env: { DEVIN_API_KEY: 'devin-key' } },
      { target: 'devin-cli', env: { WINDSURF_API_KEY: 'ws-key' } },
      { target: 'opencode', env: { OPENCODE_API_KEY: 'oc-key' } },
      { target: 'opencode-acp', env: { OPENROUTER_API_KEY: 'or-key' } },
      { target: 'opencode', env: { OPENAI_API_KEY: 'sk-openai' } },
      { target: 'pi', env: { ANTHROPIC_API_KEY: 'sk-ant' } },
      { target: 'pi-cli', env: { DEEPSEEK_API_KEY: 'sk-ds' } },
      { target: 'pi-rpc', env: { KIMI_API_KEY: 'sk-kimi' } },
      { target: 'claude-cli', env: { ANTHROPIC_API_KEY: 'sk-ant' } },
      { target: 'codex-cli', env: { OPENAI_API_KEY: 'sk-openai' } },
    ];
    for (const { target, env } of billedCases) {
      assert.equal(
        turnBillingMode(target, env),
        'billed',
        `expected ${target} with ${Object.keys(env).join(',')} to be billed`,
      );
    }

    assert.equal(turnBillingMode('ollama/llama3', {}), 'local_free');
    assert.equal(turnBillingMode('api:ollama/llama3', {}), 'local_free');
    assert.equal(turnBillingMode('lmstudio/qwen', {}), 'local_free');
    assert.equal(turnBillingMode('api:claude/claude-sonnet-4', {}), 'billed');
    assert.equal(turnBillingMode('api:agy/gemini-3-pro', {}), 'billed');
    assert.equal(turnBillingMode('api:kimi/kimi-k2', {}), 'billed');
    assert.equal(turnBillingMode('gemini/gemini-2.5-pro', {}), undefined);
    assert.equal(turnBillingMode('openai/gpt-5', {}), undefined);
    assert.equal(turnBillingMode('anthropic/claude-sonnet-4', {}), undefined);
  });

  it('stripApiModelPrefix strips Leaf-synthesized matching provider prefix while preserving intentional slashed model IDs', () => {
    // Leaf-synthesized api:<provider>/<model> strips both `api:` and the matching provider routing prefix
    assert.equal(stripApiModelPrefix('api:custom/r100-model', 'custom'), 'r100-model');
    assert.equal(stripApiModelPrefix('api:openai-compatible/r100-model', 'custom'), 'r100-model');
    assert.equal(stripApiModelPrefix('api:ollama/qwen3:8b', 'custom'), 'qwen3:8b');
    assert.equal(stripApiModelPrefix('api:openai/gpt-4o', 'openai'), 'gpt-4o');
    assert.equal(stripApiModelPrefix('api:anthropic/claude-sonnet-4-5', 'anthropic'), 'claude-sonnet-4-5');
    assert.equal(stripApiModelPrefix('api:gemini/gemini-2.5-flash', 'gemini'), 'gemini-2.5-flash');
    assert.equal(stripApiModelPrefix('api:google/gemini-2.5-pro', 'gemini'), 'gemini-2.5-pro');
    assert.equal(stripApiModelPrefix('API:CUSTOM/r100-model', 'custom'), 'r100-model');

    // Intentional multi-segment model IDs (e.g. OpenRouter) are preserved after stripping only the routing prefix
    assert.equal(stripApiModelPrefix('api:custom/anthropic/claude-3.5-sonnet', 'custom'), 'anthropic/claude-3.5-sonnet');
    assert.equal(stripApiModelPrefix('api:custom/deepseek/deepseek-chat', 'custom'), 'deepseek/deepseek-chat');
    assert.equal(stripApiModelPrefix('api:custom/openai/gpt-4o', 'custom'), 'openai/gpt-4o');
    assert.equal(stripApiModelPrefix('api:openai/gpt-4o', 'custom'), 'openai/gpt-4o');
    assert.equal(stripApiModelPrefix('api:anthropic/claude-3.5-sonnet', 'custom'), 'anthropic/claude-3.5-sonnet');
    assert.equal(stripApiModelPrefix('anthropic/claude-3.5-sonnet', 'custom'), 'anthropic/claude-3.5-sonnet');
    assert.equal(stripApiModelPrefix('anthropic/claude-sonnet-4', 'anthropic'), 'anthropic/claude-sonnet-4');
    assert.equal(stripApiModelPrefix('deepseek/deepseek-chat', 'custom'), 'deepseek/deepseek-chat');

    // Bare models, missing providerKind, mock provider, and empty suffix stay safe
    assert.equal(stripApiModelPrefix('r100-model', 'custom'), 'r100-model');
    assert.equal(stripApiModelPrefix('api:custom/r100-model'), 'custom/r100-model');
    assert.equal(stripApiModelPrefix('api:openai/gpt-4o'), 'openai/gpt-4o');
    assert.equal(stripApiModelPrefix('api:custom/r100-model', 'mock'), 'custom/r100-model');
    assert.equal(stripApiModelPrefix('api:custom/', 'custom'), 'custom/');
  });

  it('inspectConfiguredApiProviders and selectDelegateTarget honor non-secret LEAF_API_PROVIDER_SUMMARY safely when credentials are stripped', () => {
    const summaryEnv: NodeJS.ProcessEnv = {
      LEAF_API_PROVIDER_SUMMARY: JSON.stringify({
        defaultProvider: 'openai',
        providers: {
          openai: { model: 'gpt-4.1' },
          anthropic: {},
          custom: { customBaseUrl: true },
          'not-a-provider': { model: 'ignored' },
        },
      }),
    };

    const info = inspectConfiguredApiProviders({}, summaryEnv);
    assert.equal(info.defaultProvider, 'openai');
    assert.deepEqual([...info.configured.keys()].sort(), ['anthropic', 'custom', 'openai']);
    assert.equal(info.configured.get('openai')?.model, 'gpt-4.1');
    assert.equal(info.configured.get('custom')?.hasCustomBaseUrl, true);

    // Direct keyDoc takes precedence over summary when present
    const merged = inspectConfiguredApiProviders(
      { defaultProvider: 'anthropic', providers: { openai: { apiKey: 'sk-local', model: 'gpt-4o-mini' } } },
      summaryEnv,
    );
    assert.equal(merged.defaultProvider, 'anthropic');
    assert.equal(merged.configured.get('openai')?.model, 'gpt-4o-mini');

    // selectDelegateTarget resolves concrete models instead of bare "api"
    const baseOpts = {
      runtimePolicy: { schemaVersion: 1 } as LeafRuntimePolicy,
      settings: {},
      getApiInfo: () => inspectConfiguredApiProviders({}, summaryEnv),
      getActorModel: () => null,
      detectCli: () => null,
    };
    assert.deepEqual(selectDelegateTarget({ ...baseOpts, requestedCli: 'api' }), {
      transport: 'api',
      effectiveCli: 'api:openai/gpt-4.1',
      actorModel: 'api:openai/gpt-4.1',
      cliLabel: 'api',
    });
    assert.equal(selectDelegateTarget({ ...baseOpts, requestedCli: 'api:anthropic' }).actorModel, 'api:anthropic/claude-sonnet-5-6');
    assert.equal(selectDelegateTarget({ ...baseOpts, requestedCli: 'api:custom' }).actorModel, 'api:custom');

    // Malformed or control-char summaries fail safe without throwing
    assert.equal(inspectConfiguredApiProviders({}, { LEAF_API_PROVIDER_SUMMARY: '{not-json' }).configured.size, 0);
    const sanitized = inspectConfiguredApiProviders({}, {
      LEAF_API_PROVIDER_SUMMARY: JSON.stringify({
        providers: { openai: { model: 'gpt-4o\ninjected' } },
      }),
    });
    assert.equal(sanitized.configured.has('openai'), true);
    assert.equal(sanitized.configured.get('openai')?.model, undefined);
  });

  it('unifies canonical engine keys across bare CLI+settings, bare API models, and cross-prefix aliases while isolating CLI vs API channels', () => {
    // CLI cross-prefix normalization -> pool:<cli>
    for (const raw of ['pool:claude', 'delegate:claude', 'delegate:claude/claude-opus-4-6', 'cli:claude', 'cli:claude-code', 'claude', 'claude-cli', 'claude-cli/claude-opus-4-6', 'claude-code/claude-opus-4-6', 'oar-claude/claude-opus-4-6']) {
      assert.equal(normalizeCanonicalEngineKey(raw), 'pool:claude', raw);
      assert.equal(areEngineKeysEquivalent(raw, 'pool:claude'), true, raw);
      assert.equal(areEngineKeysEquivalent(raw, 'delegate:claude'), true, raw);
      assert.equal(areEngineKeysEquivalent(raw, 'api:anthropic'), false, `${raw} must stay isolated from api:anthropic`);
    }
    assert.ok(canonicalCliEngineAliases('claude').includes('claude-cli'));
    assert.ok(canonicalCliEngineAliases('claude').includes('claude-code'));
    assert.ok(canonicalCliEngineAliases('claude').includes('oar-claude'));

    // API vendor aliases & bare API models -> api:<provider>
    for (const raw of ['api:gemini', 'api:google', 'api:google/gemini-2.5-pro', 'api:aistudio', 'google/gemini-2.5-pro', 'aistudio/gemini-2.5-pro', 'gemini/gemini-2.5-pro', 'google', 'gemini', 'gemini-2.5-pro', 'api:gemini-2.5-pro']) {
      assert.equal(normalizeCanonicalEngineKey(raw), 'api:gemini', raw);
      assert.equal(areEngineKeysEquivalent(raw, 'api:gemini'), true, raw);
      assert.equal(areEngineKeysEquivalent(raw, 'pool:agy'), false, `${raw} must stay isolated from pool:agy`);
    }
    for (const raw of ['api:anthropic', 'api:anthropic/claude-opus-4-6', 'anthropic/claude-opus-4-6', 'anthropic', 'claude-opus-4-6', 'api:claude-opus-4-6']) {
      assert.equal(normalizeCanonicalEngineKey(raw), 'api:anthropic', raw);
      assert.equal(areEngineKeysEquivalent(raw, 'api:anthropic'), true, raw);
      assert.equal(areEngineKeysEquivalent(raw, 'pool:claude'), false, `${raw} must stay isolated from pool:claude`);
    }
    for (const raw of ['api:openai', 'openai/gpt-5.4', 'openai', 'gpt-5.4', 'o3-mini', 'api:gpt-5.4']) {
      assert.equal(normalizeCanonicalEngineKey(raw), 'api:openai', raw);
      assert.equal(areEngineKeysEquivalent(raw, 'api:openai'), true, raw);
      assert.equal(areEngineKeysEquivalent(raw, 'pool:codex'), false, `${raw} must stay isolated from pool:codex`);
    }

    // Custom / relay targets stay isolated from official provider keys
    assert.equal(normalizeCanonicalEngineKey('api:custom/google/gemini-2.5-pro'), 'api:custom');
    assert.equal(areEngineKeysEquivalent('api:custom/google/gemini-2.5-pro', 'api:gemini'), false);
    assert.equal(normalizeCanonicalEngineKey('openai-compatible/qwen-3'), 'api:openai-compatible');
    assert.equal(areEngineKeysEquivalent('openai-compatible/qwen-3', 'api:openai'), false);

    // Prototype-chain safety
    assert.equal(parseCliPrefixFromModel('constructor'), null);
    assert.equal(parseCliPrefixFromModel('constructor/foo'), null);
    assert.equal(parseApiTargetSpec('toString'), null);
    assert.equal(normalizeCanonicalEngineKey('constructor'), 'constructor');
    assert.equal(normalizeCanonicalEngineKey('toString'), 'tostring');

    // Actor-aware resolution with settings.json runtimeMode / actorRuntimes
    const settings = { runtimeMode: 'claude-cli', actorRuntimes: { w1: 'claude-cli' } };
    assert.equal(
      resolveActorCanonicalEngineKey({ id: 'agent1', kind: 'root', model: 'claude-opus-4-6' }, { settings, env: {} }),
      'pool:claude',
    );
    assert.equal(
      resolveActorCanonicalEngineKey({ id: 'w1', kind: 'worker', model: 'claude-opus-4-6' }, { settings, env: {} }),
      'pool:claude',
    );
    assert.equal(
      resolveActorCanonicalEngineKey({ id: 'w-bare-api', kind: 'worker', model: 'claude-opus-4-6' }, { settings, env: {} }),
      'api:anthropic',
    );
    assert.equal(
      resolveActorCanonicalEngineKey({ id: 'w-gem', kind: 'worker', model: 'google/gemini-2.5-pro' }, { settings, env: {} }),
      'api:gemini',
    );
  });

  it('supports roleModels.tool, maps dream fallback to roleModels.dream ?? roleModels.tool, and defaults unpinned agy dream/tool turns to agy-cli/gemini-helium', () => {
    const policyWithTool = validatePolicyDocument({
      schemaVersion: 1,
      roleModels: {
        worker: { model: 'codex/gpt-5.4', effort: 'high' },
        tool: { model: 'agy-cli/gemini-helium', effort: 'low', sandboxMode: 'read_only' },
      },
    });
    assert.equal(resolveRoleModelPolicy(policyWithTool, 'tool')?.model, 'agy-cli/gemini-helium');
    assert.deepEqual(
      resolveActorRoleModelPolicy(policyWithTool, { id: 'dream-agent1-c3', kind: 'worker' }),
      { role: 'tool', model: 'agy-cli/gemini-helium', effort: 'low', sandboxMode: 'read_only' },
    );

    // Explicit roleModels.dream overrides roleModels.tool while still merging partial fields from tool
    const policyWithDreamAndTool = validatePolicyDocument({
      schemaVersion: 1,
      roleModels: {
        worker: { model: 'codex/gpt-5.4' },
        tool: { model: 'agy-cli/gemini-helium', effort: 'low', sandboxMode: 'read_only' },
        dream: { model: 'agy-cli/gemini-4-neon' },
      },
    });
    assert.deepEqual(
      resolveActorRoleModelPolicy(policyWithDreamAndTool, { id: 'dream-agent1-c6', kind: 'worker' }),
      { role: 'dream', model: 'agy-cli/gemini-4-neon', effort: 'low', sandboxMode: 'read_only' },
    );

    // Dream does NOT inherit heavy worker model when dream & tool are unset
    const policyWorkerOnly = validatePolicyDocument({
      schemaVersion: 1,
      roleModels: { worker: { model: 'codex/gpt-5.4' } },
    });
    assert.equal(
      resolveActorRoleModelPolicy(policyWorkerOnly, { id: 'dream-agent1-c9', kind: 'worker' }),
      undefined,
    );

    // Unpinned agy Dream / Tool roles default to agy-cli/gemini-helium across settings, resolvedModel, and delegate:agy
    const agyFromSettings = resolveTurnExecutionPlan({
      actor: { id: 'dream-agent1-c3', kind: 'worker', model: null },
      resolvedModel: 'gemini-4-carbon-high',
      policy: policyWorkerOnly,
      settings: { rootRuntime: 'agy-cli', 'model.root': 'gemini-4-carbon-high' },
      env: {},
    });
    assert.equal(agyFromSettings.transport, 'native-cli');
    assert.equal(agyFromSettings.runtimeMode, 'agy-cli');
    assert.equal(agyFromSettings.rawCli, 'agy');
    assert.equal(agyFromSettings.strippedModel, 'gemini-helium');

    const agyFromDelegateParent = resolveTurnExecutionPlan({
      actor: { id: 'dream-agent1-c4', kind: 'worker', model: null },
      resolvedModel: 'delegate:agy/gemini-4-carbon-high',
      policy: validatePolicyDocument({ schemaVersion: 1 }),
      env: {},
    });
    assert.equal(agyFromDelegateParent.transport, 'native-cli');
    assert.equal(agyFromDelegateParent.runtimeMode, 'agy-cli');
    assert.equal(agyFromDelegateParent.strippedModel, 'gemini-helium');

    const explicitToolRoleAgy = resolveTurnExecutionPlan({
      actor: { id: 'helper-1', kind: 'worker', model: null },
      role: 'tool',
      policy: validatePolicyDocument({ schemaVersion: 1, defaultModel: 'agy-cli/gemini-4-carbon-high' }),
      env: {},
    });
    assert.equal(explicitToolRoleAgy.transport, 'native-cli');
    assert.equal(explicitToolRoleAgy.runtimeMode, 'agy-cli');
    assert.equal(explicitToolRoleAgy.strippedModel, 'gemini-helium');

    // Explicit roleModels.dream, roleModels.tool, or settings['model.tool'] is always preserved
    const pinnedDream = resolveTurnExecutionPlan({
      actor: { id: 'dream-agent1-c6', kind: 'worker', model: null },
      policy: policyWithDreamAndTool,
      settings: { rootRuntime: 'agy-cli' },
      env: {},
    });
    assert.equal(pinnedDream.strippedModel, 'gemini-4-neon');
    assert.equal(pinnedDream.matchedPolicyRole, 'dream');

    const pinnedSettingsTool = resolveTurnExecutionPlan({
      actor: { id: 'dream-agent1-c7', kind: 'worker', model: null },
      policy: validatePolicyDocument({ schemaVersion: 1 }),
      settings: { rootRuntime: 'agy-cli', 'model.tool': 'gemini-4-neon' },
      env: {},
    });
    assert.equal(pinnedSettingsTool.transport, 'native-cli');
    assert.equal(pinnedSettingsTool.runtimeMode, 'agy-cli');
    assert.equal(pinnedSettingsTool.strippedModel, 'gemini-4-neon');

    // When gemini-helium is unavailable/disabled, fall back safely to parent runtime/model
    const disabledViaEnv = resolveTurnExecutionPlan({
      actor: { id: 'dream-agent1-c8', kind: 'worker', model: null },
      resolvedModel: 'gemini-4-carbon-high',
      policy: validatePolicyDocument({ schemaVersion: 1 }),
      settings: { rootRuntime: 'agy-cli' },
      env: { LEAF_DISABLE_AGY_HELIUM: '1' },
    });
    assert.equal(disabledViaEnv.transport, 'native-cli');
    assert.equal(disabledViaEnv.runtimeMode, 'agy-cli');
    assert.equal(disabledViaEnv.strippedModel, 'gemini-4-carbon-high');

    const disabledViaSettings = resolveTurnExecutionPlan({
      actor: { id: 'dream-agent1-c9', kind: 'worker', model: null },
      resolvedModel: 'gemini-4-carbon-high',
      policy: validatePolicyDocument({ schemaVersion: 1 }),
      settings: { rootRuntime: 'agy-cli', disabledModels: ['gemini-helium'] },
      env: {},
    });
    assert.equal(disabledViaSettings.strippedModel, 'gemini-4-carbon-high');

    // LEAF_TEST_FORCE_DRIVER=mock still overrides for tests
    const forcedMock = resolveTurnExecutionPlan({
      actor: { id: 'dream-agent1-c10', kind: 'worker', model: null },
      settings: { rootRuntime: 'agy-cli' },
      env: { LEAF_TEST_FORCE_DRIVER: 'mock' },
    });
    assert.equal(forcedMock.transport, 'in-process-mock');
  });
});

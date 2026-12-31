import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  inspectConfiguredApiProviders,
  resolveConfiguredWorkerModel,
  selectDelegateTarget,
} from '../src/delegate-target.ts';
import { validatePolicyDocument } from '../src/policy-schema.ts';

const EMPTY_POLICY = validatePolicyDocument({ schemaVersion: 1 });

describe('flat root + worker delegate target resolution', () => {
  it('resolves worker / model.worker as canonical worker model and falls back to legacy model.project only when worker is unset', () => {
    assert.equal(resolveConfiguredWorkerModel({}), undefined);
    assert.equal(resolveConfiguredWorkerModel({ worker: '  ' }), undefined);
    assert.equal(
      resolveConfiguredWorkerModel({ 'model.project': 'gpt-5.4-pro' }),
      'gpt-5.4-pro',
    );
    assert.equal(
      resolveConfiguredWorkerModel({ 'model.worker': 'gpt-5.4-mini', 'model.project': 'gpt-5.4-pro' }),
      'gpt-5.4-mini',
    );
    assert.equal(
      resolveConfiguredWorkerModel({
        worker: 'gpt-5.4',
        'model.worker': 'gpt-5.4-mini',
        'model.project': 'gpt-5.4-pro',
      }),
      'gpt-5.4',
    );
  });

  it('uses unified worker setting across API (auto / api) and CLI runtimes, inheriting model.root only on matching runtime family', () => {
    const openaiApiInfo = inspectConfiguredApiProviders({}, { OPENAI_API_KEY: 'sk-test-openai' });

    for (const requestedCli of ['auto', 'api'] as const) {
      const apiWorker = selectDelegateTarget({
        requestedCli,
        runtimePolicy: EMPTY_POLICY,
        settings: {
          rootRuntime: 'api',
          projectRuntime: 'api',
          activeProviderKind: 'openai',
          'model.root': 'gpt-5.4',
          worker: 'gpt-5.4-pro',
        },
        getApiInfo: () => openaiApiInfo,
        getActorModel: () => null,
        detectCli: () => null,
      });
      assert.equal(apiWorker.transport, 'api');
      assert.equal(apiWorker.actorModel, 'api:openai/gpt-5.4-pro');
    }

    // Legacy un-migrated settings.json with only model.project still resolves cleanly on read
    const legacyUnmigrated = selectDelegateTarget({
      requestedCli: 'auto',
      runtimePolicy: EMPTY_POLICY,
      settings: {
        rootRuntime: 'codex-cli',
        projectRuntime: 'codex-cli',
        'model.root': 'gpt-5',
        'model.project': 'gpt-5.3-codex',
      },
      getApiInfo: () => inspectConfiguredApiProviders({}, {}),
      getActorModel: () => null,
      detectCli: () => 'codex',
    });
    assert.equal(legacyUnmigrated.transport, 'cli');
    assert.equal(legacyUnmigrated.actorModel, 'delegate:codex/gpt-5.3-codex');

    // Cross-runtime (claude root + codex worker runtime) without worker override never leaks claude model into codex
    const crossRuntimeDefault = selectDelegateTarget({
      requestedCli: 'auto',
      runtimePolicy: EMPTY_POLICY,
      settings: {
        rootRuntime: 'claude-cli',
        'model.root': 'sonnet',
        projectRuntime: 'codex-cli',
      },
      getApiInfo: () => inspectConfiguredApiProviders({}, {}),
      getActorModel: () => null,
      detectCli: () => 'codex',
    });
    assert.equal(crossRuntimeDefault.actorModel, 'delegate:codex');

    // Same-runtime family without worker override inherits model.root
    const sameRuntimeInherited = selectDelegateTarget({
      requestedCli: 'auto',
      runtimePolicy: EMPTY_POLICY,
      settings: {
        rootRuntime: 'codex-cli',
        'model.root': 'gpt-5.4',
        projectRuntime: 'codex',
      },
      getApiInfo: () => inspectConfiguredApiProviders({}, {}),
      getActorModel: () => null,
      detectCli: () => 'codex',
    });
    assert.equal(sameRuntimeInherited.actorModel, 'delegate:codex/gpt-5.4');
  });

  it('keeps an AGY worker off the root Carbon tier when no worker model is pinned', () => {
    const target = selectDelegateTarget({
      requestedCli: 'agy',
      rolePolicy: { model: undefined } as never,
      runtimePolicy: EMPTY_POLICY,
      settings: { rootRuntime: 'agy-cli', projectRuntime: 'agy', 'model.root': 'gemini-4-carbon-high' },
      getApiInfo: () => inspectConfiguredApiProviders({}, {}),
      getActorModel: () => null,
      detectCli: () => 'agy',
    });
    assert.equal(target.actorModel, 'delegate:agy/gemini-4-neon');
  });

  it('prefers the configured worker role model over same-runtime root inheritance', () => {
    const target = selectDelegateTarget({
      requestedCli: 'agy',
      rolePolicy: { model: 'gemini-2.5-flash' } as never,
      runtimePolicy: EMPTY_POLICY,
      settings: { rootRuntime: 'agy-cli', projectRuntime: 'agy', 'model.root': 'gemini-4-carbon-high' },
      getApiInfo: () => inspectConfiguredApiProviders({}, {}),
      getActorModel: () => null,
      detectCli: () => 'agy',
    });
    assert.equal(target.actorModel, 'delegate:agy/gemini-2.5-flash');
  });

  it('does not requalify a native CLI root model as an API model', () => {
    const geminiApiInfo = inspectConfiguredApiProviders({}, { GEMINI_API_KEY: 'gemini-test-key' });
    const target = selectDelegateTarget({
      requestedCli: 'api',
      runtimePolicy: EMPTY_POLICY,
      settings: {
        rootRuntime: 'agy-cli',
        projectRuntime: 'agy',
        'model.root': 'gemini-4-carbon-high',
      },
      getApiInfo: () => geminiApiInfo,
      getActorModel: () => null,
      detectCli: () => 'agy',
    });
    assert.equal(target.transport, 'api');
    assert.equal(target.actorModel, 'api:gemini/gemini-3.8-flash');
  });

  it('still honors an explicitly API-qualified root model while the CLI runtime is selected', () => {
    const geminiApiInfo = inspectConfiguredApiProviders({}, { GEMINI_API_KEY: 'gemini-test-key' });
    const target = selectDelegateTarget({
      requestedCli: 'api',
      runtimePolicy: EMPTY_POLICY,
      settings: {
        rootRuntime: 'agy-cli',
        projectRuntime: 'agy',
        'model.root': 'api:gemini/gemini-4-carbon',
      },
      getApiInfo: () => geminiApiInfo,
      getActorModel: () => null,
      detectCli: () => 'agy',
    });
    assert.equal(target.actorModel, 'api:gemini/gemini-4-carbon');
  });
});

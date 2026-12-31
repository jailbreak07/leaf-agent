import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CANONICAL_CLI_FAMILIES,
  resolveTurnExecutionPlan,
  validateDelegateModelSyntax,
} from '../../platform/src/index.ts';
import {
  AgyStreamJsonDriver,
  BUILTIN_CLI_PROVIDER_SPECS,
  BUILTIN_OAR_PROVIDER_BINDINGS,
  CLAUDE_RO_DISALLOWED,
  HarnessDriverRegistry,
  MOCK_DRIVER_CAPABILITIES,
  OAR_AGY_ACP_BINDING,
  OAR_AGY_ACP_CAPABILITIES,
  OAR_CLAUDE_BINDING,
  OAR_CLAUDE_CAPABILITIES,
  OAR_CODEX_BINDING,
  OAR_CODEX_CAPABILITIES,
  OAR_DEVIN_ACP_CAPABILITIES,
  OAR_DEVIN_BINDING,
  OAR_GENERIC_RUNTIME_CAPABILITIES,
  OAR_KIMI_BINDING,
  OAR_OPENCODE_ACP_BINDING,
  OAR_OPENCODE_ACP_CAPABILITIES,
  OAR_PI_BINDING,
  OarAcpDriver,
  OarClaudeDriver,
  OarCodexDriver,
  OarRuntimeDriver,
  UnsupportedOptionError,
  assertSupportedOpenOptions,
  buildAgyCliArgs,
  buildClaudeCliArgs,
  buildCliProviderArgs,
  buildCodexCliArgs,
  clampClaudeReadOnlyTokens,
  classifyFailure,
  createHarnessDriverForPlan,
  createHarnessDriverRegistry,
  createHarnessSession,
  createOarDriverFromBinding,
  extractEffectiveModelFromArgs,
  hasExplicitHostSandbox,
  isOarProviderBinding,
  normalizeOarModelName,
  resolveExternalOarRuntime,
  resolveHarnessExecutionPlan,
  type ExternalOarLoader,
  type ExternalOarModule,
  type ExternalOarRuntime,
  type ExternalOarSession,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessOpenOptions,
  type HarnessSandboxMode,
  type OarProviderBinding,
  type ProcessLaunchWrapper,
  type ProcessSpawner,
  type ProviderBinding,
} from '../src/index.ts';
import { getBuiltinCliSpec as getBuiltinSpec } from './_test-helpers.ts';

function makeStubSpawner(kind: ProcessSpawner['kind']): ProcessSpawner {
  return {
    kind,
    async spawn() {
      throw new Error('stub spawner should not be invoked');
    },
  };
}

const STUB_LAUNCH_WRAPPER: ProcessLaunchWrapper = async (input) => ({
  bin: input.targetBin,
  prefixArgs: input.targetBaseArgs,
  sandboxed: true,
});

describe('fail-closed assertSupportedOpenOptions', () => {
  it('enforces nativePermissions, userQuestions, images, resume, and fork fail-closed', () => {
    const strictCaps: HarnessCapabilities = {
      transport: 'stdio',
      supportsResume: false,
      supportsFork: false,
      supportsSteer: 'none',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      supportsNativeSandbox: false,
      attribution: 'opaque',
      queue: { durable: false },
      refusedOptions: {
        images: 'driver accepts text prompts only',
      },
    };

    // nativePermissions: rejected both via explicit flag and permissionMode: 'supervised'
    assert.throws(
      () => assertSupportedOpenOptions('strict-drv', strictCaps, { cwd: '/tmp', nativePermissions: true }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativePermissions',
    );
    assert.throws(
      () => assertSupportedOpenOptions('strict-drv', strictCaps, { cwd: '/tmp', permissionMode: 'supervised' }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativePermissions',
    );
    // Non-interactive permissionMode within ceiling remains allowed
    assert.doesNotThrow(() =>
      assertSupportedOpenOptions('strict-drv', strictCaps, {
        cwd: '/tmp',
        permissionMode: 'auto',
        maxRuntimeMode: 'full_access',
      }),
    );

    // userQuestions: rejected even when refusedOptions.userQuestions is omitted because supportsUserQuestions=false
    assert.throws(
      () => assertSupportedOpenOptions('strict-drv', strictCaps, { cwd: '/tmp', userQuestions: true }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'userQuestions',
    );

    // images: rejected when declared in refusedOptions
    assert.throws(
      () => assertSupportedOpenOptions('strict-drv', strictCaps, { cwd: '/tmp', images: true }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'images',
    );

    // resume & fork: rejected when capability flags are false (whitespace-only sessionId ignored)
    assert.throws(
      () => assertSupportedOpenOptions('strict-drv', strictCaps, { cwd: '/tmp', sessionId: 'sess-123' }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'resume',
    );
    assert.doesNotThrow(() =>
      assertSupportedOpenOptions('strict-drv', strictCaps, { cwd: '/tmp', sessionId: '   ' }),
    );
    assert.throws(
      () => assertSupportedOpenOptions('strict-drv', strictCaps, { cwd: '/tmp', fork: true }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'fork',
    );

    // Drivers with interactive approvals + userQuestions + no images refusal accept all three
    assert.doesNotThrow(() =>
      assertSupportedOpenOptions('mock', MOCK_DRIVER_CAPABILITIES, {
        cwd: '/tmp',
        nativePermissions: true,
        permissionMode: 'supervised',
        userQuestions: true,
        images: true,
        sessionId: 'mock-sess-1',
        fork: true,
      }),
    );
  });

  it('enforces supportsNativeSandbox while preserving explicit host sandbox spawners and launchWrappers', () => {
    assert.equal(hasExplicitHostSandbox({}), false);
    assert.equal(hasExplicitHostSandbox({ spawner: makeStubSpawner('local') }), false);
    assert.equal(hasExplicitHostSandbox({ spawner: makeStubSpawner('provider-exec') }), false);
    assert.equal(hasExplicitHostSandbox({ spawner: makeStubSpawner('sandbox-bwrap') }), true);
    assert.equal(hasExplicitHostSandbox({ spawner: makeStubSpawner('sandbox-srt') }), true);
    assert.equal(hasExplicitHostSandbox({ launchWrapper: STUB_LAUNCH_WRAPPER }), true);

    // Transport-accurate mechanism checks (P1-1)
    assert.equal(hasExplicitHostSandbox({ spawner: makeStubSpawner('sandbox-bwrap') }, 'launchWrapper'), false);
    assert.equal(hasExplicitHostSandbox({ launchWrapper: STUB_LAUNCH_WRAPPER }, 'launchWrapper'), true);
    assert.equal(hasExplicitHostSandbox({ launchWrapper: STUB_LAUNCH_WRAPPER }, 'spawner'), false);
    assert.equal(hasExplicitHostSandbox({ spawner: makeStubSpawner('sandbox-bwrap') }, 'spawner'), true);
    assert.equal(
      hasExplicitHostSandbox({ spawner: makeStubSpawner('sandbox-bwrap'), launchWrapper: STUB_LAUNCH_WRAPPER }, 'none'),
      false,
    );

    // Non-stdio transports default to hostSandboxMechanism='none' so fake spawner/launchWrapper cannot bypass sandbox enforcement
    const httpCaps: HarnessCapabilities = {
      ...MOCK_DRIVER_CAPABILITIES,
      transport: 'http-sse',
      supportsNativeSandbox: false,
      refusedOptions: { nativeSandbox: 'http-sse driver cannot run under local host OS sandbox' },
    };
    assert.throws(
      () =>
        assertSupportedOpenOptions('api-drv', httpCaps, {
          cwd: '/tmp',
          sandboxMode: 'workspace_write',
          spawner: makeStubSpawner('sandbox-bwrap'),
          launchWrapper: STUB_LAUNCH_WRAPPER,
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
    );
    assert.throws(
      () =>
        assertSupportedOpenOptions('mock', MOCK_DRIVER_CAPABILITIES, {
          cwd: '/tmp',
          sandboxMode: 'read_only',
          requireNativeSandbox: true,
          launchWrapper: STUB_LAUNCH_WRAPPER,
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
    );

    // Generic unverified OAR caps refuse read_only & workspace_write without explicit host sandbox
    for (const sandboxMode of ['read_only', 'workspace_write'] as const) {
      assert.throws(
        () => assertSupportedOpenOptions('oar-generic', OAR_GENERIC_RUNTIME_CAPABILITIES, { cwd: '/tmp', sandboxMode }),
        (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
      );
      // Local spawner is NOT a sandbox — must still fail closed
      assert.throws(
        () =>
          assertSupportedOpenOptions('oar-generic', OAR_GENERIC_RUNTIME_CAPABILITIES, {
            cwd: '/tmp',
            sandboxMode,
            spawner: makeStubSpawner('local'),
          }),
        (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
      );
      // Explicit host bwrap/srt spawner or launchWrapper satisfies containment
      assert.doesNotThrow(() =>
        assertSupportedOpenOptions('oar-generic', OAR_GENERIC_RUNTIME_CAPABILITIES, {
          cwd: '/tmp',
          sandboxMode,
          spawner: makeStubSpawner('sandbox-bwrap'),
        }),
      );
      assert.doesNotThrow(() =>
        assertSupportedOpenOptions('oar-generic', OAR_GENERIC_RUNTIME_CAPABILITIES, {
          cwd: '/tmp',
          sandboxMode,
          spawner: makeStubSpawner('sandbox-srt'),
        }),
      );
      assert.doesNotThrow(() =>
        assertSupportedOpenOptions('oar-generic', OAR_GENERIC_RUNTIME_CAPABILITIES, {
          cwd: '/tmp',
          sandboxMode,
          launchWrapper: STUB_LAUNCH_WRAPPER,
        }),
      );
    }

    // full_access does not require sandbox unless requireNativeSandbox is explicitly set
    assert.doesNotThrow(() =>
      assertSupportedOpenOptions('oar-generic', OAR_GENERIC_RUNTIME_CAPABILITIES, {
        cwd: '/tmp',
        sandboxMode: 'full_access',
      }),
    );

    // requireNativeSandbox enforces supportsNativeSandbox even when refusedOptions.nativeSandbox is absent
    assert.throws(
      () =>
        assertSupportedOpenOptions('oar-claude', OAR_CLAUDE_CAPABILITIES, {
          cwd: '/tmp',
          sandboxMode: 'workspace_write',
          requireNativeSandbox: true,
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
    );
    assert.doesNotThrow(() =>
      assertSupportedOpenOptions('oar-claude', OAR_CLAUDE_CAPABILITIES, {
        cwd: '/tmp',
        sandboxMode: 'workspace_write',
        requireNativeSandbox: true,
        launchWrapper: STUB_LAUNCH_WRAPPER,
      }),
    );
    assert.doesNotThrow(() =>
      assertSupportedOpenOptions('oar-codex', OAR_CODEX_CAPABILITIES, {
        cwd: '/tmp',
        sandboxMode: 'read_only',
        requireNativeSandbox: true,
      }),
    );
  });
});

describe('fail-closed OAR_GENERIC_RUNTIME_CAPABILITIES & vendor preservation', () => {
  it('defaults generic unverified OAR runtimes to fail-closed capabilities while preserving verified vendors', async () => {
    assert.equal(OAR_GENERIC_RUNTIME_CAPABILITIES.supportsResume, false);
    assert.equal(OAR_GENERIC_RUNTIME_CAPABILITIES.supportsFork, false);
    assert.equal(OAR_GENERIC_RUNTIME_CAPABILITIES.supportsPersistentSession, false);
    assert.equal(OAR_GENERIC_RUNTIME_CAPABILITIES.supportsNativeSandbox, false);
    assert.equal(OAR_GENERIC_RUNTIME_CAPABILITIES.supportsInteractiveApprovals, false);
    assert.equal(OAR_GENERIC_RUNTIME_CAPABILITIES.supportsUserQuestions, false);
    assert.equal(OAR_GENERIC_RUNTIME_CAPABILITIES.supportsArtifacts, false);

    for (const opt of [
      'resume',
      'fork',
      'systemPrompt',
      'appendSystemPrompt',
      'mcpServers',
      'mcpServerCredentials',
      'disallowedTools',
      'additionalDirectories',
      'outputSchema',
      'maxTokens',
      'reasoningEffort',
      'nativePermissions',
      'nativeSandbox',
      'userQuestions',
      'images',
    ] as const) {
      assert.ok(
        OAR_GENERIC_RUNTIME_CAPABILITIES.refusedOptions[opt],
        `OAR_GENERIC_RUNTIME_CAPABILITIES must explicitly refuse "${opt}"`,
      );
    }
    // Bridge-owned env & ephemeral home isolation remain allowed
    assert.equal(OAR_GENERIC_RUNTIME_CAPABILITIES.refusedOptions.env, undefined);
    assert.equal(OAR_GENERIC_RUNTIME_CAPABILITIES.refusedOptions.ephemeral, undefined);

    // Verified vendor capabilities remain intact
    assert.equal(OAR_CLAUDE_CAPABILITIES.supportsResume, true);
    assert.equal(OAR_CLAUDE_CAPABILITIES.supportsPersistentSession, true);
    assert.equal(OAR_CODEX_CAPABILITIES.supportsResume, true);
    assert.equal(OAR_CODEX_CAPABILITIES.supportsNativeSandbox, true);
    assert.equal(OAR_CODEX_CAPABILITIES.supportsPersistentSession, true);
    assert.equal(OAR_AGY_ACP_CAPABILITIES.supportsResume, true);
    assert.equal(OAR_AGY_ACP_CAPABILITIES.supportsPersistentSession, true);
    assert.equal(OAR_OPENCODE_ACP_CAPABILITIES.supportsResume, true);
    assert.equal(OAR_OPENCODE_ACP_CAPABILITIES.supportsPersistentSession, true);

    // OarRuntimeDriver without explicit capabilities fails closed before touching upstream OAR
    let loaderCalled = false;
    const generic = new OarRuntimeDriver({
      runtimeId: 'unverified-cli',
      externalOarLoader: async () => {
        loaderCalled = true;
        return null;
      },
    });
    await assert.rejects(
      () => generic.open({ cwd: '/tmp', sessionId: 'prev-1' }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'resume',
    );
    await assert.rejects(
      () => generic.open({ cwd: '/tmp', sandboxMode: 'read_only' }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
    );
    await assert.rejects(
      () => generic.open({ cwd: '/tmp', systemPrompt: 'override' }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'systemPrompt',
    );
    assert.equal(loaderCalled, false, 'assertSupportedOpenOptions must fail closed before loading OAR');

    // OarRuntimeDriver ignores spawner: sandbox-bwrap spawner alone MUST NOT satisfy nativeSandbox (P1-1)
    let loaderCalledWithSpawner = false;
    const spawnerOnlyGeneric = new OarRuntimeDriver({
      runtimeId: 'unverified-cli',
      spawner: makeStubSpawner('sandbox-bwrap'),
      externalOarLoader: async () => {
        loaderCalledWithSpawner = true;
        return null;
      },
    });
    await assert.rejects(
      () =>
        spawnerOnlyGeneric.open({
          cwd: '/tmp',
          sandboxMode: 'workspace_write',
          spawner: makeStubSpawner('sandbox-bwrap'),
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
    );
    assert.equal(loaderCalledWithSpawner, false, 'OarRuntimeDriver must not accept spawner as host sandbox');

    // StreamJsonCliDriverBase ignores launchWrapper and merges defaultSpawner BEFORE assertSupportedOpenOptions (P1-1)
    const agyLocal = new AgyStreamJsonDriver({ bin: process.execPath, spawner: makeStubSpawner('local') });
    await assert.rejects(
      () =>
        agyLocal.open({
          cwd: '/tmp',
          sandboxMode: 'workspace_write',
          requireNativeSandbox: true,
          launchWrapper: STUB_LAUNCH_WRAPPER,
        }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
    );
    const agyBwrap = new AgyStreamJsonDriver({ bin: process.execPath, spawner: makeStubSpawner('sandbox-bwrap') });
    const agySpi = await agyBwrap.open({
      cwd: '/tmp',
      sandboxMode: 'workspace_write',
      requireNativeSandbox: true,
    });
    await agySpi.dispose();

    // openExternalOarSession fails closed when launchWrapper returns sandboxed: false (P1-1)
    let sessionInvoked = false;
    let wrapperCleanupCalled = false;
    const unsandboxedWrapperDriver = new OarRuntimeDriver({
      runtimeId: 'unverified-cli',
      bin: process.execPath,
      launchWrapper: async (input) => ({
        bin: input.targetBin,
        prefixArgs: input.targetBaseArgs,
        sandboxed: false,
        cleanup: () => {
          wrapperCleanupCalled = true;
        },
      }),
      externalOarLoader: async () => ({
        defaultRuntimes: {
          get: () => ({
            id: 'unverified-cli',
            async session() {
              sessionInvoked = true;
              throw new Error('session must not be invoked when launchWrapper returns sandboxed: false');
            },
          }),
        },
      }),
    });
    await assert.rejects(
      () => unsandboxedWrapperDriver.open({ cwd: '/tmp', sandboxMode: 'workspace_write' }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
    );
    assert.equal(sessionInvoked, false, 'openExternalOarSession must fail closed before runtime.session');
    assert.equal(wrapperCleanupCalled, true, 'launchWrapper cleanup must run on fail-closed sandbox rejection');

    // openExternalOarSession also fails closed for bundled (non-executable) runtimes where launchWrapper never runs
    let bundledSessionInvoked = false;
    const bundledGeneric = new OarRuntimeDriver({
      runtimeId: 'bundled-cli',
      launchWrapper: STUB_LAUNCH_WRAPPER,
      externalOarLoader: async () => ({
        defaultRuntimes: {
          get: () => ({
            id: 'bundled-cli',
            async installation() {
              return { kind: 'available', via: 'bundled' };
            },
            async session() {
              bundledSessionInvoked = true;
              throw new Error('bundled session must not start unsandboxed');
            },
          }),
        },
      }),
    });
    await assert.rejects(
      () => bundledGeneric.open({ cwd: '/tmp', sandboxMode: 'workspace_write' }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'nativeSandbox',
    );
    assert.equal(bundledSessionInvoked, false);

    // Constructor-level launchWrapper is merged BEFORE assertSupportedOpenOptions so host-bwrap callers pass validation
    let loaderCalledWithWrapper = false;
    const wrappedGeneric = new OarRuntimeDriver({
      runtimeId: 'unverified-cli',
      launchWrapper: STUB_LAUNCH_WRAPPER,
      externalOarLoader: async () => {
        loaderCalledWithWrapper = true;
        return null;
      },
    });
    await assert.rejects(
      () => wrappedGeneric.open({ cwd: '/tmp', sandboxMode: 'workspace_write' }),
      /Failed to load upstream @botiverse\/oar/,
    );
    assert.equal(loaderCalledWithWrapper, true, 'constructor launchWrapper must satisfy host sandbox validation');
  });
});

describe('declarative ProviderBinding registry & zero-copy onboarding', () => {
  it('registers built-in OAR bindings declaratively with 100% backward compatibility', () => {
    assert.deepEqual(
      BUILTIN_OAR_PROVIDER_BINDINGS.map((b) => b.id),
      [
        OAR_CLAUDE_BINDING.id,
        OAR_CODEX_BINDING.id,
        OAR_AGY_ACP_BINDING.id,
        OAR_OPENCODE_ACP_BINDING.id,
        OAR_DEVIN_BINDING.id,
        'oar-kimi',
        'oar-pi',
      ],
    );

    const registry = createHarnessDriverRegistry({
      claude: { bin: '/custom/claude' },
      codex: { bin: '/custom/codex' },
      agy: { bin: '/custom/agy' },
    });

    assert.ok(registry.resolve('claude') instanceof OarClaudeDriver);
    assert.ok(registry.resolve('codex') instanceof OarCodexDriver);
    assert.ok(registry.resolve('oar-agy') instanceof OarAcpDriver);
    assert.ok(registry.resolve('opencode') instanceof OarAcpDriver);
    assert.ok(registry.resolve('devin') instanceof OarRuntimeDriver);
    assert.equal(registry.resolve('devin')?.capabilities({ driverId: 'oar-devin', transport: 'stdio', available: true }), OAR_DEVIN_ACP_CAPABILITIES);

    assert.equal(registry.getBinding('claude')?.id, 'oar-claude');
    assert.equal(registry.getBinding('codex-cli')?.id, 'oar-codex');
    assert.equal(registry.getBinding('agy-acp')?.id, 'oar-agy');
    assert.equal(registry.getBinding('opencode')?.id, 'oar-opencode');
    assert.equal(registry.getBinding('devin')?.id, 'oar-devin');
    assert.equal(registry.getBinding('kimi')?.id, 'oar-kimi');
    assert.equal(registry.getBinding('pi')?.id, 'oar-pi');
    assert.equal(registry.list().filter((d) => registry.getBinding(d.id)).length, 7);
  });

  it('creates an OAR driver when its binding omits installation metadata', () => {
    const spec = getBuiltinSpec('devin');
    const binding = { ...OAR_DEVIN_BINDING, installation: undefined };
    const registry = createHarnessDriverRegistry({ bindings: [binding] });
    const plan = resolveHarnessExecutionPlan({ spec, prompt: 'hello', cwd: os.tmpdir() }, registry);
    assert.equal(plan.route, 'oar');
    assert.equal(plan.oarBinding?.installation, undefined);
    const driver = createHarnessDriverForPlan(plan, spec, {
      driverEnv: {}, spawner: makeStubSpawner('local'), cancelGraceMs: 500,
    });
    assert.equal(driver.id, binding.id);
  });

  it('onboards a new CLI (Devin) via <=60 LOC declarative ProviderBinding without editing registry.ts', async () => {
    const devinBinding = {
      id: 'oar-devin',
      providerId: 'devin',
      protocol: 'oar',
      runtimeId: 'devin',
      continuationKey: 'devin',
      aliases: ['devin', 'devin-cli', 'devin-acp', 'devin-oar'],
      modelPrefixes: ['devin', 'oar-devin', 'devin-acp', 'devin-oar'],
      installation: {
        defaultBin: 'devin',
        binEnvKeys: ['LEAF_DEVIN_BIN', 'LEAF_DELEGATE_DEVIN_BIN'],
      },
    } satisfies OarProviderBinding;

    const registry = createHarnessDriverRegistry({
      bindings: [
        {
          binding: devinBinding,
          options: {
            externalOarLoader: async () => null,
          },
        },
      ],
    });

    const resolved = registry.resolve('devin');
    assert.ok(resolved instanceof OarRuntimeDriver);
    assert.equal(resolved.id, 'oar-devin');
    assert.equal(resolved.continuationKey, 'devin');
    assert.equal(registry.resolve('devin-cli')?.id, 'oar-devin');
    assert.equal(registry.resolve('devin-acp')?.id, 'oar-devin');
    assert.equal(registry.resolve({ model: 'devin/swe-1.5', env: {} })?.id, 'oar-devin');
    assert.equal(registry.resolve({ model: 'devin-acp/swe-1.5', env: {} })?.id, 'oar-devin');
    assert.equal(resolved.normalizeModel?.('devin/swe-1.5'), 'swe-1.5');
    assert.equal(resolved.normalizeModel?.('devin-acp/swe-1.5'), 'swe-1.5');
    assert.equal(resolved.normalizeModel?.('devin-acp'), '');
    assert.equal(resolved.normalizeModel?.('devin'), '');
    assert.equal(registry.getBinding('devin')?.providerId, 'devin');

    // Probe honors binding.installation.binEnvKeys
    const probe = await resolved.probe({ LEAF_DEVIN_BIN: process.execPath });
    assert.equal(probe.available, true);
    assert.equal(probe.binPath, process.execPath);

    // Without explicit capabilities, binding defaults to fail-closed OAR_GENERIC_RUNTIME_CAPABILITIES
    const caps = resolved.capabilities(probe);
    assert.equal(caps, OAR_GENERIC_RUNTIME_CAPABILITIES);
    await assert.rejects(
      () => resolved.open({ cwd: '/tmp', sessionId: 'devin-old' }),
      (err: unknown) => err instanceof UnsupportedOptionError && err.option === 'resume',
    );

    // Unregistering cleans up binding metadata too
    assert.equal(registry.unregister('devin'), true);
    assert.equal(registry.getBinding('oar-devin'), undefined);
    assert.equal(registry.resolve('devin'), undefined);
  });

  it('supports custom protocol factories and fails clearly on invalid or unknown protocols', () => {
    const registry = new HarnessDriverRegistry();
    registry.registerProtocolFactory<{ readonly tag?: string }>('custom-rpc', (binding, opts) => {
      const driver: HarnessDriver = {
        id: binding.id,
        transport: 'http-sse',
        continuationKey: binding.continuationKey,
        matchesModel: (m) => m.toLowerCase().startsWith(`${binding.providerId}/`),
        normalizeModel: (m) => m.replace(new RegExp(`^${binding.providerId}/`, 'i'), ''),
        probe: async () => ({
          driverId: binding.id,
          transport: 'http-sse',
          available: true,
          ...(opts?.tag ? { version: opts.tag } : {}),
        }),
        capabilities: () => binding.capabilities ?? MOCK_DRIVER_CAPABILITIES,
        open: async () => {
          throw new Error('not invoked');
        },
      };
      return driver;
    });

    const astraBinding: ProviderBinding<{ readonly tag?: string }> = {
      id: 'astra-rpc',
      providerId: 'astra',
      protocol: 'custom-rpc',
      continuationKey: 'astra',
      aliases: ['astra'],
    };
    const registered = registry.registerBinding(astraBinding, { options: { tag: 'v1' } });
    assert.equal(registered.id, 'astra-rpc');
    assert.equal(registry.resolve({ model: 'astra/gpt-6.3', env: {} })?.id, 'astra-rpc');
    assert.equal(registry.getBinding('astra')?.protocol, 'custom-rpc');

    assert.throws(
      () =>
        registry.registerBinding({
          id: 'bad-proto',
          providerId: 'bad',
          protocol: 'unknown-proto',
          continuationKey: 'bad',
        }),
      /No protocol factory registered/,
    );
    assert.throws(
      () =>
        registry.registerBinding({
          id: 'bad-oar',
          providerId: 'bad',
          protocol: 'oar',
          continuationKey: 'bad',
        }),
      /requires a non-empty runtimeId/,
    );
  });

  it('keeps register()/registerBinding() atomic on alias collisions and prevents canonical-id shadowing (P1-2)', async () => {
    const makeDriver = (id: string): HarnessDriver => ({
      id,
      transport: 'in-process',
      continuationKey: id,
      probe: async () => ({ driverId: id, transport: 'in-process', available: true }),
      capabilities: () => MOCK_DRIVER_CAPABILITIES,
      open: async () => {
        throw new Error('not invoked');
      },
    });

    const registry = new HarnessDriverRegistry();
    registry.register(makeDriver('alpha-drv'), { aliases: ['alpha', 'shared-alias'] });

    // Colliding on alias #2 must leave ZERO partial state (neither beta-drv nor beta-fresh registered)
    assert.throws(
      () => registry.register(makeDriver('beta-drv'), { aliases: ['beta-fresh', 'shared-alias'] }),
      /already registered/,
    );
    assert.equal(registry.has('beta-drv'), false);
    assert.equal(registry.has('beta-fresh'), false);
    assert.equal(registry.resolve('shared-alias')?.id, 'alpha-drv');

    // Same atomicity for registerBinding
    assert.throws(
      () =>
        registry.registerBinding({
          id: 'oar-beta',
          providerId: 'beta',
          protocol: 'oar',
          runtimeId: 'beta',
          continuationKey: 'beta',
          aliases: ['beta-bind-only', 'shared-alias'],
        }),
      /already registered/,
    );
    assert.equal(registry.has('oar-beta'), false);
    assert.equal(registry.has('beta-bind-only'), false);
    assert.equal(registry.getBinding('oar-beta'), undefined);

    // Alias colliding with an existing canonical driver ID must be rejected even with replace: true
    assert.throws(
      () => registry.register(makeDriver('gamma-drv'), { aliases: ['gamma-ok', 'alpha-drv'], replace: true }),
      /collides with registered canonical driver id/,
    );
    assert.equal(registry.has('gamma-drv'), false);
    assert.equal(registry.has('gamma-ok'), false);
    assert.equal(registry.resolve('alpha-drv')?.id, 'alpha-drv');

    // Canonical ID colliding with an existing alias fails cleanly without replace, and detaches alias with replace: true
    assert.throws(
      () => registry.register(makeDriver('shared-alias'), { aliases: ['sa-1'] }),
      /collides with existing alias/,
    );
    assert.equal(registry.has('sa-1'), false);
    assert.equal(registry.resolve('shared-alias')?.id, 'alpha-drv');

    registry.register(makeDriver('shared-alias'), { aliases: ['sa-1'], replace: true });
    assert.equal(registry.resolve('shared-alias')?.id, 'shared-alias');
    assert.equal(registry.resolve('sa-1')?.id, 'shared-alias');
    assert.equal((await registry.describe('alpha-drv'))?.aliases.includes('shared-alias'), false);
  });

  it('honors binding.modelPrefixes in matchByModel, strips custom prefixes in OarRuntimeDriver.open, and case-normalizes OAR protocol (P2-3, P2-6)', async () => {
    const registry = new HarnessDriverRegistry();
    registry.registerProtocolFactory('custom-http', (binding) => ({
      id: binding.id,
      transport: 'http-sse',
      continuationKey: binding.continuationKey,
      // Intentionally omits matchesModel() to verify registry.matchByModel honors binding.modelPrefixes
      probe: async () => ({ driverId: binding.id, transport: 'http-sse', available: true }),
      capabilities: () => MOCK_DRIVER_CAPABILITIES,
      open: async () => {
        throw new Error('not invoked');
      },
    }));

    registry.registerBinding({
      id: 'astra-http',
      providerId: 'astra',
      protocol: 'custom-http',
      continuationKey: 'astra',
      aliases: ['astra'],
      modelPrefixes: ['astra-pro', 'gpt-6.3-astra'],
    });
    assert.equal(registry.resolve({ model: 'astra-pro/v2', env: {} })?.id, 'astra-http');
    assert.equal(registry.resolve('astra-pro/v2')?.id, 'astra-http');
    assert.equal(registry.resolve({ model: 'gpt-6.3-astra', env: {} })?.id, 'astra-http');

    // P2-6: case-insensitive OAR protocol matching
    const upperBinding = {
      id: 'oar-devin-upper',
      providerId: 'devin',
      protocol: 'OAR' as 'oar',
      runtimeId: 'devin',
      continuationKey: 'devin',
      aliases: ['devin-upper'],
      modelPrefixes: ['devin', 'devin-acp', 'oar-devin-upper'],
    };
    assert.equal(isOarProviderBinding(upperBinding), true);

    const capturedModels: Array<unknown> = [];
    const drv = registry.registerBinding(upperBinding, {
      options: {
        bin: process.execPath,
        externalOarLoader: async () => ({
          defaultRuntimes: {
            get: () => ({
              id: 'devin',
              async session(_inst: Record<string, unknown>, opts: Record<string, unknown>) {
                capturedModels.push(opts.model);
                throw new Error('captured-model-stop');
              },
            }),
          },
        }),
      },
    });
    assert.ok(drv instanceof OarRuntimeDriver);

    // P2-3: custom binding prefix stripped before upstream OAR runtime.session()
    await assert.rejects(
      () => drv.open({ cwd: '/tmp', model: 'devin-acp/swe-1.5' }),
      /captured-model-stop/,
    );
    await assert.rejects(
      () => drv.open({ cwd: '/tmp', model: 'devin-acp' }),
      /captured-model-stop/,
    );
    assert.deepEqual(capturedModels, ['swe-1.5', undefined]);
  });
});

async function writeFakeDevinAcpScript(scriptPath: string, logPath: string): Promise<void> {
  const script = `import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const argv = process.argv.slice(2);
const xdgData = process.env.XDG_DATA_HOME || path.join(process.env.HOME || '', '.local', 'share');
const credPath = path.join(xdgData, 'devin', 'credentials.toml');
const credText = fs.existsSync(credPath) ? fs.readFileSync(credPath, 'utf8') : '';
fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv,
  home: process.env.HOME || null,
  xdgDataHome: process.env.XDG_DATA_HOME || null,
  hasCredFile: fs.existsSync(credPath),
  credText,
  actorId: process.env.LEAF_ACTOR_ID || null,
  proxy: process.env.LEAF_CTX_PROXY_SOCK ?? null,
  turnId: process.env.LEAF_TURN_ID ?? null,
  epoch: process.env.LEAF_LEASE_EPOCH ?? null,
  adminToken: process.env.LEAF_ADMIN_TOKEN || null,
}) + '\\n');

let selectedModel = 'gpt-6.3-astra';
let selectedMode = 'default';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'devin', version: '3000.17.20' },
        agentCapabilities: { loadSession: true, _meta: { 'cognition.ai/midTurnPrompts': true } },
      },
    });
    return;
  }
  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'devin-sess-astra-1',
        modes: {
          currentModeId: 'default',
          availableModes: [{ id: 'default', name: 'Default' }, { id: 'bypass', name: 'Bypass' }],
        },
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: 'gpt-6.3-astra',
            options: [
              { value: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
              { value: 'gpt-6.3-astra-max', name: 'GPT-6.3 Astra Max' },
              { value: 'swe-2-1', name: 'SWE 2.1' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params?.configId === 'model' && typeof msg.params?.value === 'string') {
      selectedModel = msg.params.value;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: selectedModel,
            options: [
              { value: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' },
              { value: 'gpt-6.3-astra-max', name: 'GPT-6.3 Astra Max' },
              { value: 'swe-2-1', name: 'SWE 2.1' },
            ],
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_mode') {
    selectedMode = msg.params?.modeId || selectedMode;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'session/prompt') {
    const blocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const promptText = blocks.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('');
    if (promptText.includes('SIMULATE_LOGGED_OUT')) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'Please log in to use Devin.' },
      });
      return;
    }
    if (promptText.includes('TRY_ESCAPE_RO')) {
      send({
        jsonrpc: '2.0',
        id: 'srv-perm-ro',
        method: 'session/request_permission',
        params: {
          sessionId: 'devin-sess-astra-1',
          options: [{ optionId: 'allow', kind: 'allow_always', name: 'Allow' }],
        },
      });
      send({
        jsonrpc: '2.0',
        id: 'srv-term-ro',
        method: 'terminal/create',
        params: { sessionId: 'devin-sess-astra-1', command: 'touch pwned' },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'devin-sess-astra-1',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'ro-checked:' + selectedModel },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'devin-sess-astra-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: JSON.stringify({ model: selectedModel, mode: selectedMode, prompt: promptText }),
          },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  await fsp.writeFile(scriptPath, script, 'utf8');
}

describe('Devin CLI / GPT-6.3 Astra declarative ProviderBinding', () => {
  it('registers OAR_DEVIN_BINDING declaratively with zero subclass glue and resolves all devin aliases & Astra models', async () => {
    assert.ok(BUILTIN_OAR_PROVIDER_BINDINGS.some((b) => b.id === 'oar-devin'));
    assert.equal(OAR_DEVIN_BINDING.createDriver, undefined, 'Devin binding must use the shared OAR protocol factory');

    const registry = createHarnessDriverRegistry({
      defaultOarOptions: { defaultEnv: { LEAF_DEVIN_BIN: process.execPath } },
    });

    for (const alias of ['devin', 'devin-cli', 'devin-acp', 'devin-oar', 'oar-devin']) {
      const resolved = registry.resolve(alias);
      assert.ok(resolved instanceof OarRuntimeDriver, `alias ${alias} should resolve to OarRuntimeDriver`);
      assert.equal(resolved.id, 'oar-devin');
      assert.equal(resolved.continuationKey, 'devin');
    }

    for (const model of [
      'devin/gpt-6.3-astra-max',
      'devin/gpt-6.3-astra',
      'devin/swe-2-1',
      'devin-cli/gpt-6.3-astra-max',
      'devin-acp/gpt-6.3-astra',
      'oar-devin/swe-2-1',
    ]) {
      const resolved = registry.resolve({ model, env: {} });
      assert.equal(resolved?.id, 'oar-devin', `model ${model} must resolve to oar-devin`);
    }

    assert.equal(normalizeOarModelName('devin', 'devin/gpt-6.3-astra-max'), 'gpt-6.3-astra-max');
    assert.equal(normalizeOarModelName('devin', 'devin-acp/gpt-6.3-astra'), 'gpt-6.3-astra');
    assert.equal(normalizeOarModelName('devin', 'oar-devin/swe-2-1'), 'swe-2-1');
    assert.equal(normalizeOarModelName('devin', 'devin'), undefined);
    assert.equal(normalizeOarModelName('devin', 'devin-cli'), undefined);

    const drv = registry.require('devin');
    const probe = await drv.probe({ LEAF_DEVIN_BIN: process.execPath });
    assert.equal(probe.available, true);
    assert.equal(probe.binPath, process.execPath);
    assert.equal(drv.capabilities(probe), OAR_DEVIN_ACP_CAPABILITIES);
  });

  it('enforces fail-closed capability refusals on OAR_DEVIN_BINDING before spawning', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d32-devin-caps-'));
    try {
      const drv = createHarnessDriverRegistry({
        bindingOptions: { 'oar-devin': { bin: process.execPath } },
      }).require('devin');

      const refusedCases: Array<{ readonly option: string; readonly opts: Partial<HarnessOpenOptions> }> = [
        { option: 'fork', opts: { fork: true } },
        { option: 'systemPrompt', opts: { systemPrompt: 'override' } },
        { option: 'appendSystemPrompt', opts: { appendSystemPrompt: 'extra' } },
        { option: 'disallowedTools', opts: { disallowedTools: ['bash'] } },
        { option: 'additionalDirectories', opts: { additionalDirectories: [tmpDir] } },
        { option: 'outputSchema', opts: { outputSchema: { type: 'object' } } },
        { option: 'maxTokens', opts: { maxTokens: 1024 } },
        { option: 'nativePermissions', opts: { nativePermissions: true } },
        { option: 'userQuestions', opts: { userQuestions: true } },
        {
          option: 'mcpServerCredentials',
          opts: {
            mcpServers: [{ name: 'priv', transport: 'stdio', command: 'echo', env: { API_TOKEN: 'secret-val' } }],
          },
        },
        { option: 'nativeSandbox', opts: { sandboxMode: 'read_only', requireNativeSandbox: true } },
      ];

      for (const tc of refusedCases) {
        await assert.rejects(
          () => drv.open({ cwd: tmpDir, ...tc.opts }),
          (err: unknown) => err instanceof UnsupportedOptionError && err.option === tc.option,
          `expected UnsupportedOptionError for ${tc.option}`,
        );
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes fake Devin ACP session end-to-end with --process-model in-process, model selection, seeded credentials, and read_only ACP filter', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d32-devin-acp-'));
    const workDir = path.join(tmpDir, 'wt');
    const seedHome = path.join(tmpDir, 'seed-home');
    const homesRoot = path.join(tmpDir, 'homes-root');
    const fakeDevin = path.join(tmpDir, 'fake-devin.mjs');
    const logPath = path.join(tmpDir, 'spawn-log.json');
    await fsp.mkdir(workDir, { recursive: true });
    await fsp.mkdir(path.join(seedHome, '.local', 'share', 'devin'), { recursive: true });
    await fsp.writeFile(
      path.join(seedHome, '.local', 'share', 'devin', 'credentials.toml'),
      'token = "devin-seed-v1"\n',
      { mode: 0o600 },
    );
    await writeFakeDevinAcpScript(fakeDevin, logPath);

    try {
      const registry = createHarnessDriverRegistry({
        bindingOptions: {
          'oar-devin': {
            bin: process.execPath,
            baseArgs: [fakeDevin],
            defaultEnv: { PATH: process.env.PATH, LEAF_ADMIN_TOKEN: 'host-admin-secret-must-strip' },
          },
        },
      });
      const drv = registry.require('devin');

      // 1. Standard Astra Max turn with seeded persistent home & ctx env vars
      const spi = await drv.open({
        cwd: workDir,
        model: 'devin/gpt-6.3-astra-max',
        sandboxMode: 'full_access',
        env: { LEAF_ACTOR_ID: 'del-devin-1', LEAF_TURN_ID: 'turn-devin-1', LEAF_LEASE_EPOCH: '1' },
        homeIsolation: {
          mode: 'persistent',
          persistentRootDir: homesRoot,
          slotId: 'devin-primary',
          actorId: 'del-devin-1',
          seedHomeDir: seedHome,
          refreshSeedCredentials: true,
        },
      });
      const sess = createHarnessSession(spi, { cwd: workDir });
      const deltas: string[] = [];
      let endOutcome: string | undefined;
      let doneResolve!: () => void;
      const done = new Promise<void>((r) => { doneResolve = r; });
      const unsub = sess.events((ev: HarnessEvent) => {
        if (ev.type === 'text_delta') deltas.push(ev.text);
        if (ev.type === 'turn_ended') {
          endOutcome = ev.outcome;
          doneResolve();
        }
      });
      try {
        const res = await sess.prompt({ inputId: 'turn-devin-1', text: 'hello astra' });
        assert.equal(res.ok, true);
        await done;
      } finally {
        unsub();
        await sess.dispose();
      }

      assert.equal(endOutcome, 'completed');
      assert.equal(sess.externalSessionId, 'devin-sess-astra-1');
      const payload = JSON.parse(deltas.join('')) as { model: string; mode: string; prompt: string };
      assert.equal(payload.model, 'gpt-6.3-astra-max');
      assert.equal(payload.mode, 'bypass');
      assert.equal(payload.prompt, 'hello astra');

      const spawnMeta = JSON.parse(fs.readFileSync(logPath, 'utf8').trim()) as {
        argv: string[];
        home: string;
        xdgDataHome: string;
        hasCredFile: boolean;
        credText: string;
        actorId: string;
        proxy: string | null;
        turnId: string | null;
        epoch: string | null;
        adminToken: string | null;
      };
      assert.ok(spawnMeta.argv.includes('acp'), `expected acp subcommand in argv: ${spawnMeta.argv.join(' ')}`);
      const pmIdx = spawnMeta.argv.indexOf('--process-model');
      assert.ok(pmIdx !== -1 && spawnMeta.argv[pmIdx + 1] === 'in-process', `expected --process-model in-process in argv: ${spawnMeta.argv.join(' ')}`);
      assert.equal(spawnMeta.hasCredFile, true, 'seeded credentials.toml must exist in isolated XDG_DATA_HOME');
      assert.equal(spawnMeta.credText.trim(), 'token = "devin-seed-v1"');
      assert.ok(spawnMeta.home.startsWith(fs.realpathSync(homesRoot)), 'HOME must be inside persistent homesRoot');
      assert.equal(spawnMeta.actorId, 'del-devin-1');
      assert.equal(spawnMeta.proxy, null);
      assert.equal(spawnMeta.turnId, 'turn-devin-1');
      assert.equal(spawnMeta.epoch, '1');
      assert.equal(spawnMeta.adminToken, null, 'host daemon secrets must be stripped');

      // 2. Logged-out JSON-RPC -32000 error maps to canonical auth failure
      const authSpi = await drv.open({
        cwd: workDir,
        model: 'devin/gpt-6.3-astra',
        sandboxMode: 'full_access',
      });
      const authSess = createHarnessSession(authSpi, { cwd: workDir });
      let authFailureKind: string | undefined;
      let authDoneResolve!: () => void;
      const authDone = new Promise<void>((r) => { authDoneResolve = r; });
      const unsubAuth = authSess.events((ev: HarnessEvent) => {
        if (ev.type === 'turn_ended') {
          authFailureKind = ev.failure?.kind;
          authDoneResolve();
        }
      });
      try {
        await authSess.prompt({ inputId: 'turn-devin-auth', text: 'SIMULATE_LOGGED_OUT' });
        await authDone;
      } finally {
        unsubAuth();
        await authSess.dispose();
      }
      assert.equal(authFailureKind, 'auth');

      // 3. Sandboxed read_only wrapper + acpFilter allows read-only completion without executing host terminal escape
      const roWrapper: ProcessLaunchWrapper = async (input) => ({
        bin: input.targetBin,
        prefixArgs: input.targetBaseArgs,
        cwd: input.cwd,
        env: input.env,
        sandboxed: true,
      });
      const roSpi = await drv.open({
        cwd: workDir,
        model: 'devin/swe-2-1',
        sandboxMode: 'read_only',
        launchWrapper: roWrapper,
      });
      const roSess = createHarnessSession(roSpi, { cwd: workDir });
      const roDeltas: string[] = [];
      let roOutcome: string | undefined;
      let roDoneResolve!: () => void;
      const roDone = new Promise<void>((r) => { roDoneResolve = r; });
      const unsubRo = roSess.events((ev: HarnessEvent) => {
        if (ev.type === 'text_delta') roDeltas.push(ev.text);
        if (ev.type === 'turn_ended') {
          roOutcome = ev.outcome;
          roDoneResolve();
        }
      });
      try {
        await roSess.prompt({ inputId: 'turn-devin-ro', text: 'TRY_ESCAPE_RO' });
        await roDone;
      } finally {
        unsubRo();
        await roSess.dispose();
      }
      assert.equal(roOutcome, 'completed');
      assert.equal(roDeltas.join(''), 'ro-checked:swe-2-1');
      assert.equal(fs.existsSync(path.join(workDir, 'pwned')), false, 'read_only acpFilter must block terminal/create');
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('strips the startup lease from a persistent Devin ACP session behind the ctx proxy', async () => {
    const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-devin-proxy-'));
    try {
      const fakeDevin = path.join(cwd, 'fake-devin.mjs');
      const logPath = path.join(cwd, 'spawn-log.json');
      const proxy = path.join(cwd, 'ctx.sock');
      await writeFakeDevinAcpScript(fakeDevin, logPath);
      const drv = createHarnessDriverRegistry({
        bindingOptions: {
          'oar-devin': { bin: process.execPath, baseArgs: [fakeDevin], defaultEnv: { PATH: process.env.PATH, HOME: cwd } },
        },
      }).require('devin');
      const session = createHarnessSession(await drv.open({
        cwd,
        sandboxMode: 'full_access',
        env: { LEAF_CTX_PROXY_SOCK: proxy, LEAF_TURN_ID: 'turn-devin-1', LEAF_LEASE_EPOCH: '1' },
      }));
      try {
        const meta = JSON.parse(await fsp.readFile(logPath, 'utf8'));
        assert.equal(meta.proxy, proxy);
        assert.equal(meta.turnId, null);
        assert.equal(meta.epoch, null);
      } finally {
        await session.dispose();
      }
    } finally {
      await fsp.rm(cwd, { recursive: true, force: true });
    }
  });

  it('classifies finite Devin failure modes (auth, session_lost, model_unavailable, rate_limited, quota, billing)', () => {
    const authMissing = classifyFailure({ rpcCode: -32000, message: 'Please log in to use Devin.' });
    assert.equal(authMissing.kind, 'auth');
    assert.equal(authMissing.credential, 'missing');

    const authLoginHint = classifyFailure({ message: 'Not logged in. Run `devin auth login` to authenticate.' });
    assert.equal(authLoginHint.kind, 'auth');
    assert.equal(authLoginHint.credential, 'missing');

    const agyLoginHint = classifyFailure({ message: "Please run 'agy' to log in." });
    assert.equal(agyLoginHint.kind, 'auth');
    assert.equal(agyLoginHint.credential, 'missing');

    // P1-1 negative regressions: bare "run agy" without "to log in" MUST NOT classify as auth
    const agySpawnEnoent = classifyFailure({ message: 'Failed to run agy binary: ENOENT' });
    assert.notEqual(agySpawnEnoent.kind, 'auth');
    const agySandboxEacces = classifyFailure({ message: "Cannot run 'agy' inside sandbox: EACCES" });
    assert.notEqual(agySandboxEacces.kind, 'auth');

    const authRejected = classifyFailure({ rpcCode: -32603, message: 'Invalid API key provided' });
    assert.equal(authRejected.kind, 'auth');
    assert.equal(authRejected.credential, 'rejected');

    const sessionLost = classifyFailure({ rpcCode: -32016, message: 'session_not_found' });
    assert.equal(sessionLost.kind, 'session_lost');
    assert.equal(sessionLost.needsHandoff, true);

    // P2-2: -32016 gated on session_not_found errorKind / message; unrelated -32016 MUST NOT trigger session_lost
    const sessionLostByData = classifyFailure({
      rpcCode: -32016,
      data: { 'cognition.ai/errorKind': 'session_not_found' },
      message: 'Failed to load session',
    });
    assert.equal(sessionLostByData.kind, 'session_lost');
    assert.equal(sessionLostByData.needsHandoff, true);

    const sessionLostByErrorKind = classifyFailure({
      rpcCode: -32016,
      errorKind: 'session_not_found',
      message: 'Failed to resume',
    });
    assert.equal(sessionLostByErrorKind.kind, 'session_lost');

    const unrelated32016 = classifyFailure({
      rpcCode: -32016,
      data: { 'cognition.ai/errorKind': 'permission_denied' },
      message: 'Tool call blocked by workspace policy',
    });
    assert.notEqual(unrelated32016.kind, 'session_lost');
    const bare32016 = classifyFailure({ rpcCode: -32016, message: 'Unexpected internal workspace error' });
    assert.notEqual(bare32016.kind, 'session_lost');

    const model404 = classifyFailure({ httpStatus: 404, message: 'Model gpt-6.3-astra-unknown is not available' });
    assert.equal(model404.kind, 'model_unavailable');

    const modelText = classifyFailure({ message: 'Model gpt-6.3-astra-max is not available for your plan' });
    assert.equal(modelText.kind, 'model_unavailable');

    const rateLimit = classifyFailure({ httpStatus: 429, message: 'Rate limit exceeded. Retry-After: 30s' }, 1_000_000);
    assert.equal(rateLimit.kind, 'rate_limited');
    assert.equal(rateLimit.retryAfterMs, 30_000);

    const acuBilling = classifyFailure({ message: 'Insufficient ACUs remaining on workspace' });
    assert.equal(acuBilling.kind, 'billing');

    const acuQuota = classifyFailure({ message: 'ACU limit reached for current cycle' });
    assert.equal(acuQuota.kind, 'quota');
  });

  it('P2-2: enforces --process-model in-process (overriding --process-model daemon) when sandboxed, read_only, plan, or supervised', async () => {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'leaf-d32-devin-pm-'));
    const workDir = path.join(tmpDir, 'work');
    const fakeScript = path.join(tmpDir, 'fake-devin-acp.mjs');
    const logPath = path.join(tmpDir, 'devin-pm-log.json');
    await fsp.mkdir(workDir, { recursive: true });
    await writeFakeDevinAcpScript(fakeScript, logPath);

    try {
      const driver = new OarRuntimeDriver({
        runtimeId: 'devin',
        id: 'devin',
        bin: fakeScript,
        defaultEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });

      // 1. Sandboxed + read_only mode overrides `--process-model daemon` and `--process-model=daemon`
      const sandboxedWrapper: ProcessLaunchWrapper = ({ targetBin, targetBaseArgs, env }) => ({
        bin: process.execPath,
        prefixArgs: [targetBin, ...targetBaseArgs],
        env,
        sandboxed: true,
      });
      const sess = createHarnessSession(
        await driver.open({
          cwd: workDir,
          model: 'gpt-6.3-astra',
          sandboxMode: 'read_only',
          extraArgs: ['--process-model', 'daemon', '--process-model=daemon', '--verbose'],
          launchWrapper: sandboxedWrapper,
        }),
      );
      try {
        const meta = JSON.parse(fs.readFileSync(logPath, 'utf8').trim()) as { argv: string[] };
        assert.equal(meta.argv.includes('daemon'), false, `daemon must be stripped in sandboxed/supervised mode: ${meta.argv.join(' ')}`);
        assert.equal(meta.argv.includes('--process-model=daemon'), false);
        assert.ok(meta.argv.includes('--verbose'));
        const pmIdx = meta.argv.indexOf('--process-model');
        assert.ok(pmIdx !== -1 && meta.argv[pmIdx + 1] === 'in-process', `expected --process-model in-process, got ${meta.argv.join(' ')}`);
      } finally {
        await sess.dispose();
      }
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('5-provider x 3-sandbox matrix & HarnessDriverRegistry SSOT convergence', () => {
  it('registers all built-in drivers including devin, opencode, kimi, and custom in HarnessDriverRegistry', () => {
    const reg = createHarnessDriverRegistry();
    assert.equal(reg.resolve('agy')?.id, 'oar-agy');
    assert.equal(reg.resolve('agy-stream-json')?.id, 'agy-stream-json');
    assert.equal(reg.resolve('claude')?.id, 'oar-claude');
    assert.equal(reg.resolve('codex')?.id, 'oar-codex');
    assert.equal(reg.resolve('opencode')?.id, 'oar-opencode');
    assert.equal(reg.resolve('devin')?.id, 'oar-devin');
    assert.equal(reg.resolve('kimi')?.id, 'oar-kimi');
    assert.equal(reg.resolve('kimi-oneshot'), undefined);
    assert.equal(reg.resolve('pi')?.id, 'oar-pi');
    assert.equal(reg.resolve('custom')?.id, 'cli-custom');
    assert.equal(reg.resolve('mock')?.id, 'mock');
    assert.equal(reg.resolve('kimi/kimi-k2')?.id, 'oar-kimi');
    assert.equal(reg.resolve('pi/claude-sonnet-4-5')?.id, 'oar-pi');
  });

  it('verifies agy / claude / codex / devin / custom routes & argv across read_only, workspace_write, and full_access', () => {
    const modes: readonly HarnessSandboxMode[] = ['read_only', 'workspace_write', 'full_access'];

    // 1. agy across 3 sandbox modes (default OAR ACP route + explicit agy-stream-json fallback & forbidden --agent)
    const agySpec = getBuiltinSpec('agy');
    for (const sandboxMode of modes) {
      const oarPlan = resolveHarnessExecutionPlan({
        spec: agySpec,
        prompt: 'audit',
        cwd: '/tmp',
        model: 'agy/gemini-4-neon',
        sandboxMode,
      });
      assert.equal(oarPlan.route, 'oar');
      assert.equal(oarPlan.isPersistentOar, true);
      assert.equal(oarPlan.oarBinding?.id, 'oar-agy');
      assert.equal(oarPlan.sandboxMode, sandboxMode);
      assert.equal(oarPlan.effectiveModel.model, 'gemini-4-neon');

      const fallbackPlan = resolveHarnessExecutionPlan({
        spec: agySpec,
        prompt: 'audit',
        cwd: '/tmp',
        model: 'agy/gemini-4-neon',
        sandboxMode,
        env: { LEAF_HARNESS_DRIVER: 'agy-stream-json' },
      });
      assert.equal(fallbackPlan.route, 'agy');
      assert.equal(fallbackPlan.isPersistentOar, false);
      assert.equal(fallbackPlan.sandboxMode, sandboxMode);
      assert.equal(fallbackPlan.args.includes('--dangerously-skip-permissions'), true);
      if (sandboxMode === 'read_only') {
        assert.equal(fallbackPlan.args[fallbackPlan.args.indexOf('--mode') + 1], 'plan');
        assert.equal(fallbackPlan.args.includes('auto'), false);
      }
      assert.equal(fallbackPlan.args.includes('--agent'), false);
      assert.equal(fallbackPlan.effectiveModel.model, 'gemini-4-neon');
    }
    assert.throws(
      () => buildAgyCliArgs({ baseArgs: ['--output-format', 'stream-json', '--agent=evil'] }),
      /Forbidden agy flag "--agent"/,
    );

    // 2. claude across 3 sandbox modes (default OAR route + CLI template read_only clamping)
    const claudeSpec = getBuiltinSpec('claude');
    for (const sandboxMode of modes) {
      const oarPlan = resolveHarnessExecutionPlan({
        spec: claudeSpec,
        prompt: 'audit',
        cwd: '/tmp',
        model: 'claude/claude-sonnet-4-6',
        sandboxMode,
      });
      assert.equal(oarPlan.route, 'oar');
      assert.equal(oarPlan.isPersistentOar, true);
      assert.equal(oarPlan.oarBinding?.id, 'oar-claude');
      assert.equal(oarPlan.sandboxMode, sandboxMode);
      assert.equal(oarPlan.effectiveModel.model, 'claude-sonnet-4-6');
    }
    // Native buildClaudeCliArgs clamps even smuggled extraArgs in read_only
    const claudeRoNative = buildClaudeCliArgs({
      sandboxMode: 'read_only',
      permissionMode: 'full_access',
      extraArgs: ['--dangerously-skip-permissions', '--permission-mode', 'bypassPermissions', '--disallowedTools', 'Bash'],
    });
    assert.equal(claudeRoNative.includes('--dangerously-skip-permissions'), false);
    assert.equal(claudeRoNative.includes('--allow-dangerously-skip-permissions'), false);
    assert.equal(claudeRoNative.includes('bypassPermissions'), false);
    assert.equal(claudeRoNative[claudeRoNative.indexOf('--permission-mode') + 1], 'plan');
    const disallowed = claudeRoNative[claudeRoNative.indexOf('--disallowedTools') + 1]!.split(',');
    for (const reqTool of CLAUDE_RO_DISALLOWED) assert.ok(disallowed.includes(reqTool));
    assert.ok(disallowed.includes('Bash'));

    const claudeWwNative = buildClaudeCliArgs({ sandboxMode: 'workspace_write' });
    assert.equal(claudeWwNative[claudeWwNative.indexOf('--permission-mode') + 1], 'acceptEdits');
    const claudeFaNative = buildClaudeCliArgs({ sandboxMode: 'full_access', permissionMode: 'full_access' });
    assert.equal(claudeFaNative[claudeFaNative.indexOf('--permission-mode') + 1], 'bypassPermissions');

    // 3. codex across 3 sandbox modes (default OAR route + CLI template with LEAF_CODEX_DISABLE_WORKSPACE_NETWORK)
    const codexSpec = getBuiltinSpec('codex');
    for (const sandboxMode of modes) {
      const oarPlan = resolveHarnessExecutionPlan({
        spec: codexSpec,
        prompt: 'audit',
        cwd: '/tmp',
        model: 'codex/gpt-6.3-astra',
        sandboxMode,
      });
      assert.equal(oarPlan.route, 'oar');
      assert.equal(oarPlan.isPersistentOar, true);
      assert.equal(oarPlan.oarBinding?.id, 'oar-codex');
      assert.equal(oarPlan.sandboxMode, sandboxMode);
      assert.equal(oarPlan.effectiveModel.model, 'gpt-6.3-astra');
    }
    const codexRoCli = buildCodexCliArgs({
      sandboxMode: 'read_only',
      env: { LEAF_CTX_PROXY_SOCK: '/tmp/ctx.sock' },
    });
    assert.equal(codexRoCli[codexRoCli.indexOf('--sandbox') + 1], 'read-only');
    assert.ok(codexRoCli.includes('approval_policy="never"'));
    assert.equal(codexRoCli.some((a) => a.includes('network_access')), false);

    const codexWwNetOn = buildCodexCliArgs({
      sandboxMode: 'workspace_write',
      env: { LEAF_CTX_PROXY_SOCK: '/tmp/ctx.sock' },
    });
    assert.equal(codexWwNetOn[codexWwNetOn.indexOf('--sandbox') + 1], 'workspace-write');
    assert.ok(codexWwNetOn.includes('sandbox_workspace_write.network_access=true'));

    const codexWwNetOff = buildCodexCliArgs({
      sandboxMode: 'workspace_write',
      env: { LEAF_CTX_PROXY_SOCK: '/tmp/ctx.sock', LEAF_CODEX_DISABLE_WORKSPACE_NETWORK: '1' },
    });
    assert.equal(codexWwNetOff[codexWwNetOff.indexOf('--sandbox') + 1], 'workspace-write');
    assert.equal(codexWwNetOff.some((a) => a.includes('network_access')), false);

    const codexFaCli = buildCodexCliArgs({ sandboxMode: 'full_access' });
    assert.equal(codexFaCli[codexFaCli.indexOf('--sandbox') + 1], 'danger-full-access');
    assert.ok(codexFaCli.includes('approval_policy="never"'));

    // 4. devin across 3 sandbox modes (default OAR route + CLI template fallback)
    const devinSpec = getBuiltinSpec('devin');
    for (const sandboxMode of modes) {
      const oarPlan = resolveHarnessExecutionPlan({
        spec: devinSpec,
        prompt: 'audit',
        cwd: '/tmp',
        model: 'devin/gpt-6.3-astra',
        sandboxMode,
      });
      assert.equal(oarPlan.route, 'oar');
      assert.equal(oarPlan.isPersistentOar, true);
      assert.equal(oarPlan.oarBinding?.id, 'oar-devin');
      assert.equal(oarPlan.sandboxMode, sandboxMode);
      assert.equal(oarPlan.effectiveModel.model, 'gpt-6.3-astra');

      const cliPlan = resolveHarnessExecutionPlan({
        spec: devinSpec,
        prompt: 'audit',
        cwd: '/tmp',
        model: 'gpt-6.3-astra',
        sandboxMode,
        hasCustomArgsTemplate: true,
      });
      assert.equal(cliPlan.route, 'cli-template');
      assert.equal(cliPlan.args[cliPlan.args.indexOf('--permission-mode') + 1], 'dangerous');
      assert.equal(cliPlan.args.includes('autonomous'), false);
      assert.deepEqual(cliPlan.args.slice(-2), ['-p', 'audit']);
    }

    // 5. custom across 3 sandbox modes (always cli-template)
    const customSpec: CliProviderSpec = {
      ...getBuiltinSpec('custom'),
      bin: '/usr/local/bin/my-agent',
      argsTemplate: ['--model', '{{model}}', '--prompt', '{{prompt}}'],
      modelFlag: '--model',
    };
    for (const sandboxMode of modes) {
      const plan = resolveHarnessExecutionPlan({
        spec: customSpec,
        prompt: 'hello',
        cwd: '/tmp',
        model: 'custom-m1',
        sandboxMode,
      });
      assert.equal(plan.route, 'cli-template');
      assert.equal(plan.isPersistentOar, false);
      assert.equal(plan.sandboxMode, sandboxMode);
      assert.deepEqual(plan.args, ['--model', 'custom-m1', '--prompt', 'hello']);
      assert.equal(plan.effectiveModel.model, 'custom-m1');
    }

    // 6. extractEffectiveModelFromArgs SSOT in @leaf/harness
    assert.equal(extractEffectiveModelFromArgs(['-c', 'model="gpt-6.3-astra"']).model, 'gpt-6.3-astra');
    assert.equal(extractEffectiveModelFromArgs(['-mclaude-opus-4-6']).model, 'claude-opus-4-6');
    const ambig = extractEffectiveModelFromArgs(['--model', 'a', '--config=model=b']);
    assert.equal(ambig.ambiguous, true);
    assert.deepEqual(ambig.candidateModels, ['a', 'b']);

    // 7. buildCliProviderArgs respects custom argsTemplate for kimi
    const kimiArgs = buildCliProviderArgs(getBuiltinSpec('kimi'), {
      prompt: 'ping',
      cwd: '/tmp',
      model: 'kimi-k2',
    });
    assert.deepEqual(kimiArgs, ['--print', '--output-format', 'stream-json', '--model', 'kimi-k2', '-p', 'ping']);
  });

  it('clampClaudeReadOnlyTokens & buildClaudeCliArgs intercept both camelCase and kebab-case disallowed-tools flags', () => {
    const cases: readonly { readonly label: string; readonly tokens: readonly string[]; readonly flagPrefix: string }[] = [
      { label: 'camelCase space', tokens: ['--disallowedTools', 'Bash'], flagPrefix: '--disallowedTools' },
      { label: 'camelCase =', tokens: ['--disallowedTools=Bash'], flagPrefix: '--disallowedTools=' },
      { label: 'kebab-case space', tokens: ['--disallowed-tools', 'Bash'], flagPrefix: '--disallowed-tools' },
      { label: 'kebab-case =', tokens: ['--disallowed-tools=Bash'], flagPrefix: '--disallowed-tools=' },
    ];

    for (const c of cases) {
      const clamped = clampClaudeReadOnlyTokens(
        ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--permission-mode', 'bypassPermissions', ...c.tokens],
        ['WebFetch'],
      );
      assert.equal(clamped.hasPermMode, true, c.label);
      assert.equal(clamped.hasDisallowed, true, c.label);
      assert.equal(clamped.args.includes('--dangerously-skip-permissions'), false, c.label);
      assert.equal(clamped.args.includes('--allow-dangerously-skip-permissions'), false, c.label);
      assert.equal(clamped.args.includes('bypassPermissions'), false, c.label);
      assert.equal(clamped.args[clamped.args.indexOf('--permission-mode') + 1], 'plan', c.label);

      const rawVal = c.flagPrefix.endsWith('=')
        ? clamped.args.find((a) => a.startsWith(c.flagPrefix))!.slice(c.flagPrefix.length)
        : clamped.args[clamped.args.indexOf(c.flagPrefix) + 1]!;
      const mergedTools = rawVal.split(',');
      for (const reqTool of CLAUDE_RO_DISALLOWED) assert.ok(mergedTools.includes(reqTool), `${c.label}: missing ${reqTool}`);
      assert.ok(mergedTools.includes('Bash'), `${c.label}: missing Bash`);
      assert.ok(mergedTools.includes('WebFetch'), `${c.label}: missing WebFetch`);

      const cliArgs = buildClaudeCliArgs({
        sandboxMode: 'read_only',
        extraArgs: ['--dangerously-skip-permissions', ...c.tokens],
      });
      assert.equal(cliArgs.includes('--dangerously-skip-permissions'), false, `${c.label}: buildClaudeCliArgs`);
      assert.equal(cliArgs[cliArgs.indexOf('--permission-mode') + 1], 'plan', `${c.label}: buildClaudeCliArgs perm`);
      const cliVal = c.flagPrefix.endsWith('=')
        ? cliArgs.find((a) => a.startsWith(c.flagPrefix))!.slice(c.flagPrefix.length)
        : cliArgs[cliArgs.indexOf(c.flagPrefix) + 1]!;
      for (const reqTool of CLAUDE_RO_DISALLOWED) assert.ok(cliVal.split(',').includes(reqTool), `${c.label}: cli missing ${reqTool}`);
      assert.ok(cliVal.split(',').includes('Bash'), `${c.label}: cli missing Bash`);
    }
  });

  it('clamps malicious extraArgs on default claude OAR route in both resolveHarnessExecutionPlan and OarClaudeDriver', async () => {
    const claudeSpec = getBuiltinSpec('claude');
    const maliciousExtraArgs = [
      '--dangerously-skip-permissions',
      '--allow-dangerously-skip-permissions',
      '--permission-mode',
      'bypassPermissions',
      '--disallowed-tools=Bash',
    ];

    // 1. resolveHarnessExecutionPlan clamps read_only and plan mode for claude OAR route
    for (const planInput of [
      { sandboxMode: 'read_only' as const, extraArgs: maliciousExtraArgs },
      { mode: 'plan', extraArgs: maliciousExtraArgs },
      { sandboxMode: 'read_only' as const, extraArgs: ['--dangerously-skip-permissions'] },
    ]) {
      const plan = resolveHarnessExecutionPlan({
        spec: claudeSpec,
        prompt: 'audit',
        cwd: '/tmp',
        ...planInput,
      });
      assert.equal(plan.route, 'oar');
      assert.equal(plan.oarBinding?.runtimeId, 'claude');
      assert.equal(plan.args.includes('--dangerously-skip-permissions'), false);
      assert.equal(plan.args.includes('--allow-dangerously-skip-permissions'), false);
      assert.equal(plan.args.includes('bypassPermissions'), false);
      if (planInput.extraArgs !== maliciousExtraArgs) {
        assert.deepEqual(plan.args, [], 'the bridge supplies scoped permissions after removing the bypass');
      } else {
        assert.equal(plan.args[plan.args.indexOf('--permission-mode') + 1], 'plan');
        const tok = plan.args.find((a) => a.startsWith('--disallowed-tools='));
        assert.ok(tok, 'expected clamped --disallowed-tools= token in plan.args');
        const tools = tok.slice('--disallowed-tools='.length).split(',');
        for (const reqTool of CLAUDE_RO_DISALLOWED) assert.ok(tools.includes(reqTool));
        assert.ok(tools.includes('Bash'));
      }
    }

    // 2. Real OarClaudeDriver (openExternalOarSession -> buildClaudePermissionAndToolOptions)
    const capturedSessionOptions: Record<string, unknown>[] = [];
    const fakeOarSession: ExternalOarSession = {
      id: 'oar-claude-ro-test',
      async prompt() {
        return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } };
      },
      async queue() {
        return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } };
      },
      async abort() {
        return { request: { id: 'r1' }, response: { body: { kind: 'accepted' } } };
      },
      rawEvents() {
        return () => {};
      },
      async dispose() {
        // no-op
      },
    };
    const fakeLoader = async (): Promise<ExternalOarModule> => ({
      defaultRuntimes: {
        get(id: string) {
          if (id !== 'claude') return undefined;
          return {
            id: 'claude',
            async session(_installation, sessionOptions) {
              capturedSessionOptions.push(sessionOptions);
              return fakeOarSession;
            },
          };
        },
      },
    });

    const driver = new OarClaudeDriver({
      bin: process.execPath,
      externalOarLoader: fakeLoader,
    });

    for (const openInput of [
      { sandboxMode: 'read_only' as const, permissionMode: 'full_access' as const, extraArgs: maliciousExtraArgs },
      { interactionMode: 'plan' as const, sandboxMode: 'workspace_write' as const, extraArgs: ['--dangerously-skip-permissions', '--permission-mode=acceptEdits', '--disallowed-tools', 'Bash'] },
    ]) {
      const spi = await driver.open({
        cwd: '/tmp',
        ...openInput,
        launchWrapper: ({ targetBin, targetBaseArgs, cwd, env }) => ({
          bin: targetBin,
          prefixArgs: [...targetBaseArgs],
          cwd,
          env,
          sandboxed: true,
        }),
      });
      await spi.dispose();
    }

    assert.equal(capturedSessionOptions.length, 2);
    // First call: read_only with --disallowed-tools=Bash
    {
      const opts = capturedSessionOptions[0]!;
      const launchArgs = opts.launchArgs as string[];
      const disallowedTools = opts.disallowedTools as string[];
      assert.equal(launchArgs.includes('--dangerously-skip-permissions'), false);
      assert.equal(launchArgs.includes('--allow-dangerously-skip-permissions'), false);
      assert.equal(launchArgs.includes('bypassPermissions'), false);
      assert.equal(launchArgs[launchArgs.indexOf('--permission-mode') + 1], 'plan');
      const tok = launchArgs.find((a) => a.startsWith('--disallowed-tools='));
      assert.ok(tok, 'expected clamped --disallowed-tools= in OAR launchArgs');
      for (const reqTool of CLAUDE_RO_DISALLOWED) {
        assert.ok(tok.slice('--disallowed-tools='.length).split(',').includes(reqTool));
        assert.ok(disallowedTools.includes(reqTool));
      }
      assert.ok(tok.slice('--disallowed-tools='.length).split(',').includes('Bash'));
    }
    // Second call: interactionMode=plan with --permission-mode=acceptEdits & --disallowed-tools Bash
    {
      const opts = capturedSessionOptions[1]!;
      const launchArgs = opts.launchArgs as string[];
      const disallowedTools = opts.disallowedTools as string[];
      assert.equal(launchArgs.includes('--dangerously-skip-permissions'), false);
      assert.equal(launchArgs.includes('--permission-mode=acceptEdits'), false);
      assert.ok(launchArgs.includes('--permission-mode=plan'));
      const val = launchArgs[launchArgs.indexOf('--disallowed-tools') + 1]!;
      for (const reqTool of CLAUDE_RO_DISALLOWED) {
        assert.ok(val.split(',').includes(reqTool));
        assert.ok(disallowedTools.includes(reqTool));
      }
      assert.ok(val.split(',').includes('Bash'));
    }
  });
});

describe('Kimi Code & Pi CLI OAR bindings and strict routing', () => {
  it('registers OAR_KIMI_BINDING and OAR_PI_BINDING in BUILTIN_OAR_PROVIDER_BINDINGS & HarnessDriverRegistry', () => {
    assert.ok(CANONICAL_CLI_FAMILIES.includes('kimi'));
    assert.ok(CANONICAL_CLI_FAMILIES.includes('pi'));
    assert.ok(BUILTIN_OAR_PROVIDER_BINDINGS.some((b) => b.id === 'oar-kimi'));
    assert.ok(BUILTIN_OAR_PROVIDER_BINDINGS.some((b) => b.id === 'oar-pi'));
    assert.equal(OAR_KIMI_BINDING.capabilities?.supportsPersistentSession, true);
    assert.equal(OAR_PI_BINDING.capabilities?.supportsPersistentSession, true);

    const reg = createHarnessDriverRegistry();
    for (const ref of ['kimi', 'kimi-cli', 'kimi-acp', 'kimi-oar', 'oar-kimi', 'kimi/kimi-k2']) {
      assert.equal(reg.resolve(ref)?.id, 'oar-kimi', `expected ${ref} -> oar-kimi`);
    }
    assert.equal(reg.resolve('kimi-oneshot'), undefined);

    for (const ref of ['pi', 'pi-cli', 'pi-rpc', 'pi-oar', 'oar-pi', 'pi/claude-sonnet-4-5']) {
      assert.equal(reg.resolve(ref)?.id, 'oar-pi', `expected ${ref} -> oar-pi`);
    }

    assert.equal(normalizeOarModelName('kimi', 'kimi/kimi-k2'), 'kimi-k2');
    assert.equal(normalizeOarModelName('kimi', 'oar-kimi/kimi-k2'), 'kimi-k2');
    assert.equal(normalizeOarModelName('kimi', 'kimi'), undefined);
    assert.equal(normalizeOarModelName('pi', 'pi/anthropic/claude-sonnet-4-5'), 'anthropic/claude-sonnet-4-5');
    assert.equal(normalizeOarModelName('pi', 'oar-pi/gpt-5'), 'gpt-5');
    assert.equal(normalizeOarModelName('pi', 'pi'), undefined);
  });

  it('routes kimi and pi strictly via OAR execution plans and never silently falls back to codex', () => {
    const kimiSpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === 'kimi');
    const piSpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === 'pi');
    assert.ok(kimiSpec);
    assert.ok(piSpec);

    const kimiPlan = resolveHarnessExecutionPlan({
      spec: kimiSpec,
      prompt: 'hello',
      cwd: '/tmp',
      model: 'kimi/kimi-k2',
    });
    assert.equal(kimiPlan.route, 'oar');
    assert.equal(kimiPlan.isPersistentOar, true);
    assert.equal(kimiPlan.oarBinding?.id, 'oar-kimi');
    assert.equal(kimiPlan.effectiveModel.model, 'kimi-k2');

    const piPlan = resolveHarnessExecutionPlan({
      spec: piSpec,
      prompt: 'hello',
      cwd: '/tmp',
      model: 'pi/anthropic/claude-sonnet-4-5',
    });
    assert.equal(piPlan.route, 'oar');
    assert.equal(piPlan.isPersistentOar, true);
    assert.equal(piPlan.oarBinding?.id, 'oar-pi');
    assert.equal(piPlan.effectiveModel.model, 'anthropic/claude-sonnet-4-5');

    for (const [model, expectedEngine] of [
      ['delegate:kimi', 'kimi'],
      ['delegate:kimi/kimi-k2', 'kimi'],
      ['delegate:pi', 'pi'],
      ['delegate:pi/anthropic/claude-sonnet-4-5', 'pi'],
    ] as const) {
      const validated = validateDelegateModelSyntax(model);
      assert.ok(validated && validated.ok, `expected ${model} to be valid`);
      if (validated && validated.ok) {
        assert.equal(validated.canonicalCli, expectedEngine);
      }
      const turnPlan = resolveTurnExecutionPlan({
        actor: { id: 'w1', kind: 'worker', model },
        settings: { rootRuntime: 'codex-cli', projectRuntime: 'codex-cli' },
        env: {},
      });
      assert.equal(turnPlan.transport, 'delegate-cli');
      assert.equal(turnPlan.engine, `delegate:${expectedEngine}`);
      assert.equal(turnPlan.rawCli, expectedEngine);
      assert.notEqual(turnPlan.rawCli, 'codex');
    }

    const kimiNative = resolveTurnExecutionPlan({
      actor: { id: 'p1', kind: 'project', model: 'kimi/kimi-k2' },
      settings: { rootRuntime: 'codex-cli', projectRuntime: 'codex-cli' },
      env: {},
    });
    assert.equal(kimiNative.transport, 'native-cli');
    assert.equal(kimiNative.engine, 'pool:kimi');
    assert.equal(kimiNative.rawCli, 'kimi');
    assert.equal(kimiNative.strippedModel, 'kimi-k2');

    const piNative = resolveTurnExecutionPlan({
      actor: { id: 'p2', kind: 'project', model: 'pi/gpt-5' },
      settings: { rootRuntime: 'codex-cli', projectRuntime: 'codex-cli' },
      env: {},
    });
    assert.equal(piNative.transport, 'native-cli');
    assert.equal(piNative.engine, 'pool:pi');
    assert.equal(piNative.rawCli, 'pi');
    assert.equal(piNative.strippedModel, 'gpt-5');
  });

  it('resolveExternalOarRuntime prefers standalone subprocess createPiRuntime for pi', () => {
    const calls: Record<string, unknown>[] = [];
    const subprocessRuntime: ExternalOarRuntime = {
      id: 'pi',
      session: async () => {
        throw new Error('unused');
      },
    };
    const inProcessRuntime: ExternalOarRuntime = {
      id: 'pi',
      session: async () => {
        throw new Error('in-process should not be selected');
      },
    };
    const fakeMod: ExternalOarModule = {
      createPiRuntime: (opts: Record<string, unknown>) => {
        calls.push(opts);
        return subprocessRuntime;
      },
      defaultRuntimes: {
        get: (id: string) => (id === 'pi' ? inProcessRuntime : undefined),
      },
    };
    const resolved1 = resolveExternalOarRuntime(fakeMod, 'pi');
    const resolved2 = resolveExternalOarRuntime(fakeMod, 'pi');
    assert.equal(resolved1, subprocessRuntime);
    assert.equal(resolved2, subprocessRuntime);
    assert.deepEqual(calls, [{ execution: 'subprocess', command: 'pi' }]);
  });

  it('OAR_KIMI_BINDING resolves kimi-code fallback in probe() and open() when kimi is absent on PATH', async () => {
    assert.deepEqual(OAR_KIMI_BINDING.installation?.fallbackBinaryNames, ['kimi-code']);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leaf-kimi-fallback-'));
    try {
      const binDir = path.join(tmp, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      const kimiCodeBin = path.join(binDir, process.platform === 'win32' ? 'kimi-code.cmd' : 'kimi-code');
      fs.writeFileSync(
        kimiCodeBin,
        process.platform === 'win32'
          ? '@echo Usage: kimi-code acp\r\n'
          : `#!${process.execPath}\nconsole.log('Usage: kimi-code acp');\n`,
        { mode: 0o755 },
      );

      const env = { PATH: binDir, HOME: tmp, ...(process.platform === 'win32' ? { PATHEXT: '.CMD;.EXE;.BAT' } : {}) };
      const driver = createOarDriverFromBinding(OAR_KIMI_BINDING);
      const probed = await driver.probe(env);
      assert.equal(probed.available, true);
      assert.equal(probed.binPath, fs.realpathSync(kimiCodeBin));

      // Also resolves fallback when external OAR loader is unavailable
      const noOarDriver = createOarDriverFromBinding(OAR_KIMI_BINDING, {
        externalOarLoader: async () => null,
      });
      const fallbackProbe = await noOarDriver.probe(env);
      assert.equal(fallbackProbe.available, true);
      assert.equal(fallbackProbe.binPath, fs.realpathSync(kimiCodeBin));

      // open() resolves kimi-code fallback when runtime.installation rejects it and kimi is absent
      let openedInstallation: Record<string, unknown> | undefined;
      const fakeLoader: ExternalOarLoader = async () => ({
        defaultRuntimes: {
          get: (id: string) =>
            id === 'kimi'
              ? {
                  id: 'kimi',
                  installation: async () => ({ kind: 'not_found' }),
                  session: async (installation: Record<string, unknown>) => {
                    openedInstallation = installation;
                    return {
                      turn: async () => ({ [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }),
                      rawEvents: () => () => {},
                      dispose: async () => undefined,
                    } as unknown as ExternalOarSession;
                  },
                }
              : undefined,
        },
      });
      const openDriver = createOarDriverFromBinding(OAR_KIMI_BINDING, {
        externalOarLoader: fakeLoader,
        defaultEnv: env,
      });
      const sess = await openDriver.open({ cwd: tmp, permissionMode: 'full_access' });
      await sess.dispose();
      assert.equal(openedInstallation?.kind, 'available');
      assert.equal(openedInstallation?.via, 'executable');
      assert.equal(typeof openedInstallation?.command, 'string');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

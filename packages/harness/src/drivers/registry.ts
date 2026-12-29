// HarnessDriverRegistry: driver registration by ID & aliases, spec resolution, and capability listing.

import { parseCliPrefixFromModel, parseTestForceDriver } from '../../../platform/src/index.ts';
import {
  extractEffectiveModelFromArgs,
  hasModelFlagArg,
  type DriverInstallation,
  type ExtractedEffectiveModel,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessEffort,
  type HarnessSandboxMode,
  type ProcessLaunchWrapper,
  type ProcessSpawner,
  type ProviderBinding,
  type ProviderProtocolId,
  type RuntimePermissionMode,
} from '../contracts/driver.ts';
import {
  AgyStreamJsonDriver,
  buildAgyCliArgs,
  clampAgyReadOnlyTokens,
  type AgyStreamJsonDriverOptions,
} from './agy-stream-json.ts';
import {
  BUILTIN_CLI_PROVIDER_SPECS,
  TemplateCliDriver,
  buildCliProviderArgs,
  createTemplateCliDriver,
  resolveCliProviderBinFromEnv,
  type CliProviderSpec,
  type TemplateCliDriverOptions,
} from './cli-template.ts';
import {
  clampClaudeReadOnlyTokens,
} from './cli-claude.ts';
import {
  clampCodexReadOnlyTokens,
} from './cli-codex.ts';
import {
  BUILTIN_OAR_PROVIDER_BINDINGS,
  createOarDriverFromBinding,
  isOarProviderBinding,
  normalizeOarModelName,
  type OarAcpDriverOptions,
  type OarBaseDriverOptions,
  type OarClaudeDriverOptions,
  type OarCodexDriverOptions,
  type OarProviderBinding,
} from '../oar/index.ts';
import {
  MockHarnessDriver,
  isMockDriverRequested,
  type MockHarnessDriverOptions,
} from './mock-driver.ts';

export { extractEffectiveModelFromArgs, hasModelFlagArg, type ExtractedEffectiveModel };

export interface RegisterDriverOptions {
  readonly aliases?: readonly string[];
  readonly replace?: boolean;
}

export interface RegisterBindingOptions<TOptions = unknown> extends RegisterDriverOptions {
  readonly options?: TOptions;
}

export type ProviderBindingFactory<TOptions = unknown> = (
  binding: ProviderBinding<TOptions>,
  options?: TOptions,
) => HarnessDriver;

export type RegistryBindingEntry<TOptions = unknown> =
  | ProviderBinding<TOptions>
  | {
      readonly binding: ProviderBinding<TOptions>;
      readonly options?: TOptions;
      readonly aliases?: readonly string[];
      readonly replace?: boolean;
    };

export interface DriverResolveQuery {
  readonly driverId?: string | null;
  readonly model?: string | null;
  readonly env?: NodeJS.ProcessEnv;
}

export interface DriverCapabilityEntry {
  readonly driverId: string;
  readonly aliases: readonly string[];
  readonly continuationKey: string;
  readonly installation: DriverInstallation;
  readonly capabilities: HarnessCapabilities;
}

export interface CreateHarnessDriverRegistryOptions {
  readonly includeBuiltins?: boolean;
  readonly defaultDriverId?: string;
  /** Shared fallback sanitized `defaultEnv` applied to built-in drivers without an explicit `defaultEnv`. */
  readonly defaultEnv?: NodeJS.ProcessEnv;
  readonly agy?: AgyStreamJsonDriverOptions;
  /** Shared provider launch overrides forwarded to the persistent OAR binding. */
  readonly codex?: OarBaseDriverOptions;
  /** Shared provider launch overrides forwarded to the persistent OAR binding. */
  readonly claude?: OarBaseDriverOptions;
  readonly kimi?: Omit<TemplateCliDriverOptions, 'spec'>;
  readonly custom?: Omit<TemplateCliDriverOptions, 'spec'>;
  readonly oarClaude?: OarClaudeDriverOptions;
  readonly oarCodex?: OarCodexDriverOptions;
  readonly oarAgy?: Omit<OarAcpDriverOptions, 'engine'>;
  readonly oarOpencode?: Omit<OarAcpDriverOptions, 'engine'>;
  /** Shared fallback OAR options applied to every built-in declarative OAR ProviderBinding (e.g. `oar-devin`). */
  readonly defaultOarOptions?: OarBaseDriverOptions;
  /** Per-binding overrides keyed by binding id (e.g. `{ 'oar-devin': { bin: '/custom/devin' } }`). */
  readonly bindingOptions?: Readonly<Record<string, OarBaseDriverOptions>>;
  readonly mock?: MockHarnessDriverOptions;
  readonly protocolFactories?: Readonly<Record<string, ProviderBindingFactory>>;
  readonly bindings?: readonly RegistryBindingEntry[];
  readonly drivers?: readonly (
    | HarnessDriver
    | { readonly driver: HarnessDriver; readonly aliases?: readonly string[] }
  )[];
}

function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase();
}

export class HarnessDriverRegistry {
  private readonly drivers = new Map<string, HarnessDriver>();
  private readonly aliases = new Map<string, string>();
  private readonly aliasesByDriver = new Map<string, Set<string>>();
  private readonly bindings = new Map<string, ProviderBinding>();
  private readonly protocolFactories = new Map<string, ProviderBindingFactory>();
  private defaultDriverId: string;

  constructor(defaultDriverId = 'agy-stream-json') {
    this.defaultDriverId = normalizeKey(defaultDriverId);
    this.registerProtocolFactory<OarBaseDriverOptions>('oar', (binding, options) => {
      if (!isOarProviderBinding(binding)) {
        throw new Error(`OAR ProviderBinding "${binding.id}" requires a non-empty runtimeId`);
      }
      return createOarDriverFromBinding(binding, options);
    });
  }

  registerProtocolFactory<TOptions = unknown>(
    protocol: ProviderProtocolId,
    factory: ProviderBindingFactory<TOptions>,
  ): void {
    const key = normalizeKey(protocol);
    if (!key) {
      throw new Error('ProviderBinding protocol must be non-empty');
    }
    this.protocolFactories.set(key, factory as ProviderBindingFactory);
  }

  registerBinding<TOptions = unknown>(
    binding: ProviderBinding<TOptions>,
    opts: RegisterBindingOptions<TOptions> = {},
  ): HarnessDriver {
    if (!normalizeKey(binding.id)) {
      throw new Error('ProviderBinding id must be non-empty');
    }
    let driver: HarnessDriver;
    if (binding.createDriver) {
      driver = binding.createDriver(opts.options);
    } else {
      const protocolKey = normalizeKey(binding.protocol);
      const factory = this.protocolFactories.get(protocolKey);
      if (!factory) {
        throw new Error(
          `No protocol factory registered for protocol "${binding.protocol}" (binding "${binding.id}")`,
        );
      }
      driver = factory(binding as ProviderBinding, opts.options);
    }
    const mergedAliases = [
      ...(binding.aliases ?? []),
      ...(opts.aliases ?? []),
    ];
    this.register(driver, {
      ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
      replace: opts.replace,
    });
    this.bindings.set(normalizeKey(driver.id), binding as ProviderBinding);
    return driver;
  }

  getBinding(idOrAlias: string): ProviderBinding | undefined {
    const canonical = this.resolveCanonicalId(idOrAlias);
    return canonical ? this.bindings.get(canonical) : undefined;
  }

  register(driver: HarnessDriver, opts: RegisterDriverOptions = {}): void {
    const canonical = normalizeKey(driver.id);
    if (!canonical) {
      throw new Error('HarnessDriver id must be non-empty');
    }
    if (this.drivers.has(canonical) && !opts.replace) {
      throw new Error(`HarnessDriver "${driver.id}" is already registered`);
    }
    const existingAliasOwner = this.aliases.get(canonical);
    if (existingAliasOwner && existingAliasOwner !== canonical && !opts.replace) {
      throw new Error(
        `HarnessDriver id "${driver.id}" collides with existing alias for "${existingAliasOwner}"`,
      );
    }

    // Pre-validate ALL normalized aliases before mutating any internal map so failures are atomic.
    const normalizedAliases: string[] = [];
    const seenAliases = new Set<string>();
    if (opts.aliases) {
      for (const rawAlias of opts.aliases) {
        const alias = normalizeKey(rawAlias);
        if (!alias || alias === canonical || seenAliases.has(alias)) continue;
        if (this.drivers.has(alias)) {
          throw new Error(
            `Driver alias "${rawAlias}" collides with registered canonical driver id "${this.drivers.get(alias)!.id}"`,
          );
        }
        const owner = this.aliases.get(alias);
        if (owner && owner !== canonical && !opts.replace) {
          throw new Error(`Driver alias "${rawAlias}" is already registered to "${owner}"`);
        }
        seenAliases.add(alias);
        normalizedAliases.push(alias);
      }
    }

    if (this.drivers.has(canonical)) {
      this.unregister(canonical);
    }
    if (existingAliasOwner && existingAliasOwner !== canonical) {
      this.aliasesByDriver.get(existingAliasOwner)?.delete(canonical);
      this.aliases.delete(canonical);
    }

    this.drivers.set(canonical, driver);
    const aliasSet = new Set<string>();
    this.aliasesByDriver.set(canonical, aliasSet);

    for (const alias of normalizedAliases) {
      const owner = this.aliases.get(alias);
      if (owner && owner !== canonical) {
        this.aliasesByDriver.get(owner)?.delete(alias);
      }
      this.aliases.set(alias, canonical);
      aliasSet.add(alias);
    }
  }

  unregister(idOrAlias: string): boolean {
    const canonical = this.resolveCanonicalId(idOrAlias);
    if (!canonical) return false;
    this.drivers.delete(canonical);
    this.bindings.delete(canonical);
    const aliasSet = this.aliasesByDriver.get(canonical);
    if (aliasSet) {
      for (const alias of aliasSet) {
        if (this.aliases.get(alias) === canonical) this.aliases.delete(alias);
      }
      this.aliasesByDriver.delete(canonical);
    }
    return true;
  }

  has(idOrAlias: string): boolean {
    return this.resolveCanonicalId(idOrAlias) !== undefined;
  }

  get(idOrAlias: string): HarnessDriver | undefined {
    const canonical = this.resolveCanonicalId(idOrAlias);
    return canonical ? this.drivers.get(canonical) : undefined;
  }

  list(): HarnessDriver[] {
    return [...this.drivers.values()];
  }

  /**
   * Resolves a driver by explicit spec string (ID, alias, driver `matchesModel`, or `<driver>/<model>` prefix)
   * or structured query (`driverId`, `model`, `env`).
   */
  resolve(spec?: string | DriverResolveQuery): HarnessDriver | undefined {
    if (spec === undefined) {
      return this.get(this.defaultDriverId);
    }
    if (typeof spec === 'string') {
      const trimmed = spec.trim();
      if (!trimmed) return this.get(this.defaultDriverId);
      const direct = this.get(trimmed);
      if (direct) return direct;
      const byModel = this.matchByModel(trimmed);
      if (byModel) return byModel;
      return undefined;
    }

    if (spec.driverId && spec.driverId.trim()) {
      return this.resolve(spec.driverId);
    }

    const env = spec.env ?? process.env;
    const model = spec.model?.trim() ?? '';
    const lowerModel = model.toLowerCase();
    if (lowerModel === 'mock' || lowerModel.startsWith('mock/')) {
      return this.get('mock');
    }

    if (model) {
      const envDriverLower = env.LEAF_HARNESS_DRIVER?.trim().toLowerCase();
      if (
        envDriverLower === 'agy-stream-json' &&
        (lowerModel === 'agy' ||
          lowerModel === 'agy-cli' ||
          lowerModel.startsWith('agy/') ||
          lowerModel.startsWith('agy-cli/'))
      ) {
        const fallback = this.get('agy-stream-json');
        if (fallback) return fallback;
      }
      const byModel = this.matchByModel(model);
      if (byModel) return byModel;
    }

    const forcedTest = parseTestForceDriver(env.LEAF_TEST_FORCE_DRIVER);
    if (forcedTest?.kind === 'mock' || isMockDriverRequested({ model: spec.model, env })) {
      return this.get('mock');
    }
    if (forcedTest?.kind === 'cli') {
      const forcedDriver = this.resolve(forcedTest.driverId ?? forcedTest.cli);
      if (forcedDriver) return forcedDriver;
    }

    const envDriver = env.LEAF_HARNESS_DRIVER?.trim();
    if (envDriver) {
      return this.resolve(envDriver);
    }

    return this.get(this.defaultDriverId);
  }

  private matchByModel(model: string): HarnessDriver | undefined {
    const trimmed = model.trim();
    const lower = trimmed.toLowerCase();
    const slash = trimmed.indexOf('/');
    if (slash > 0) {
      const prefix = trimmed.slice(0, slash).trim();
      if (prefix) {
        const prefixed = this.get(prefix);
        if (prefixed) return prefixed;
      }
    } else {
      const cliExact = parseCliPrefixFromModel(trimmed);
      if (cliExact) {
        const exactDriver = this.get(cliExact.preferredDriverId ?? cliExact.matchedPrefix) ?? this.get(cliExact.cli);
        if (exactDriver) return exactDriver;
      }
    }
    for (const driver of this.drivers.values()) {
      if (driver.matchesModel?.(trimmed)) return driver;
    }
    for (const [canonical, binding] of this.bindings.entries()) {
      if (!binding.modelPrefixes || binding.modelPrefixes.length === 0) continue;
      const matched = binding.modelPrefixes.some((rawPrefix) => {
        const p = normalizeKey(rawPrefix);
        return Boolean(p) && (lower === p || lower.startsWith(`${p}/`));
      });
      if (matched) {
        const driver = this.drivers.get(canonical);
        if (driver) return driver;
      }
    }
    return undefined;
  }

  require(spec?: string | DriverResolveQuery): HarnessDriver {
    const found = this.resolve(spec);
    if (found) return found;
    const desc = typeof spec === 'string' ? spec : JSON.stringify(spec ?? {});
    const available = [...this.drivers.values()].map((d) => d.id).join(', ') || '(none)';
    throw new Error(`Unknown harness driver "${desc}". Registered drivers: ${available}`);
  }

  private async describeDriver(
    driver: HarnessDriver,
    env: NodeJS.ProcessEnv,
    signal?: AbortSignal,
  ): Promise<DriverCapabilityEntry> {
    const installation = await driver.probe(env, signal);
    const capabilities = driver.capabilities(installation);
    return {
      driverId: driver.id,
      aliases: [...(this.aliasesByDriver.get(normalizeKey(driver.id)) ?? [])],
      continuationKey: driver.continuationKey,
      installation,
      capabilities,
    };
  }

  async describe(
    idOrAlias: string,
    env: NodeJS.ProcessEnv = process.env,
    signal?: AbortSignal,
  ): Promise<DriverCapabilityEntry | undefined> {
    const driver = this.get(idOrAlias);
    return driver ? this.describeDriver(driver, env, signal) : undefined;
  }

  private resolveCanonicalId(idOrAlias: string): string | undefined {
    const key = normalizeKey(idOrAlias);
    if (!key) return undefined;
    if (this.drivers.has(key)) return key;
    return this.aliases.get(key);
  }
}

function pickSharedOarOverrides(
  source: Pick<
    OarBaseDriverOptions,
    'bin' | 'baseArgs' | 'defaultEnv' | 'spawner' | 'cancelGraceMs' | 'contextWindow' | 'maxLineBytes'
  > | undefined,
): OarBaseDriverOptions {
  if (!source) return {};
  return {
    ...(source.bin ? { bin: source.bin } : {}),
    ...(source.baseArgs ? { baseArgs: source.baseArgs } : {}),
    ...(source.defaultEnv ? { defaultEnv: source.defaultEnv } : {}),
    ...(source.spawner ? { spawner: source.spawner } : {}),
    ...(source.cancelGraceMs !== undefined ? { cancelGraceMs: source.cancelGraceMs } : {}),
    ...(source.contextWindow !== undefined ? { contextWindow: source.contextWindow } : {}),
    ...(source.maxLineBytes !== undefined ? { maxLineBytes: source.maxLineBytes } : {}),
  };
}

function resolveBuiltinOarBindingOverrides(
  bindingId: string,
  opts: CreateHarnessDriverRegistryOptions,
): OarBaseDriverOptions {
  const base: OarBaseDriverOptions = {
    ...(opts.defaultEnv ? { defaultEnv: opts.defaultEnv } : {}),
    ...(opts.defaultOarOptions ?? {}),
  };
  const byId = opts.bindingOptions?.[bindingId] ?? {};
  if (bindingId === 'oar-claude') {
    return { ...base, ...pickSharedOarOverrides(opts.claude), ...(opts.oarClaude ?? {}), ...byId };
  }
  if (bindingId === 'oar-codex') {
    return { ...base, ...pickSharedOarOverrides(opts.codex), ...(opts.oarCodex ?? {}), ...byId };
  }
  if (bindingId === 'oar-agy') {
    return {
      ...base,
      ...(opts.agy?.bin ? { bin: opts.agy.bin } : {}),
      ...(opts.agy?.defaultEnv ? { defaultEnv: opts.agy.defaultEnv } : {}),
      ...(opts.oarAgy ?? {}),
      ...byId,
    };
  }
  if (bindingId === 'oar-opencode') {
    return { ...base, ...(opts.oarOpencode ?? {}), ...byId };
  }
  return { ...base, ...byId };
}

export function createHarnessDriverRegistry(
  opts: CreateHarnessDriverRegistryOptions = {},
): HarnessDriverRegistry {
  const registry = new HarnessDriverRegistry(opts.defaultDriverId ?? 'oar-agy');

  if (opts.protocolFactories) {
    for (const [protocol, factory] of Object.entries(opts.protocolFactories)) {
      registry.registerProtocolFactory(protocol, factory);
    }
  }

  if (opts.includeBuiltins !== false) {
    const withDefaultEnv = <T extends { readonly defaultEnv?: NodeJS.ProcessEnv }>(
      driverOpts: T | undefined,
    ): T | undefined => {
      if (!opts.defaultEnv || driverOpts?.defaultEnv !== undefined) return driverOpts;
      return { ...(driverOpts ?? {}), defaultEnv: opts.defaultEnv } as T;
    };
    const sharedTemplateDefaultEnv =
      opts.defaultEnv ??
      opts.defaultOarOptions?.defaultEnv ??
      opts.agy?.defaultEnv ??
      opts.codex?.defaultEnv ??
      opts.claude?.defaultEnv;

    registry.register(new AgyStreamJsonDriver(withDefaultEnv(opts.agy)), {
      aliases: ['agy-stream-json', 'stream-json'],
    });
    for (const binding of BUILTIN_OAR_PROVIDER_BINDINGS) {
      registry.registerBinding(binding, {
        options: resolveBuiltinOarBindingOverrides(binding.id, opts),
      });
    }
    const customSpec = BUILTIN_CLI_PROVIDER_SPECS.find((s) => s.provider === 'custom');
    if (customSpec) {
      const customDefaultEnv = opts.custom?.defaultEnv ?? sharedTemplateDefaultEnv;
      registry.register(
        new TemplateCliDriver({
          ...opts.custom,
          spec: customSpec,
          ...(customDefaultEnv ? { defaultEnv: customDefaultEnv } : {}),
        }),
        { aliases: ['custom'] },
      );
    }
    registry.register(new MockHarnessDriver(opts.mock), {
      aliases: ['mock-driver', 'in-process'],
    });
  }

  if (opts.bindings) {
    for (const entry of opts.bindings) {
      if ('binding' in entry) {
        registry.registerBinding(entry.binding, {
          options: entry.options,
          aliases: entry.aliases,
          replace: entry.replace ?? true,
        });
      } else {
        registry.registerBinding(entry, { replace: true });
      }
    }
  }

  if (opts.drivers) {
    for (const entry of opts.drivers) {
      if ('driver' in entry) {
        registry.register(entry.driver, { aliases: entry.aliases, replace: true });
      } else {
        registry.register(entry, { replace: true });
      }
    }
  }

  return registry;
}

export type HarnessExecutionRoute = 'mock' | 'agy' | 'oar' | 'cli-template';

export interface ResolveHarnessExecutionPlanInput {
  readonly spec: CliProviderSpec;
  readonly prompt: string;
  readonly cwd: string;
  readonly model?: string;
  readonly conversationId?: string | null;
  readonly forceFreshSession?: boolean;
  readonly effort?: HarnessEffort;
  readonly mode?: string;
  readonly sandboxMode?: HarnessSandboxMode;
  readonly readOnly?: boolean;
  readonly goals?: boolean;
  readonly subagents?: boolean;
  readonly vars?: Readonly<Record<string, string>>;
  readonly additionalWritableDirs?: readonly string[];
  readonly extraArgs?: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly hasCustomArgsTemplate?: boolean;
  readonly hasCustomBinOverride?: boolean;
}

export interface HarnessExecutionPlan {
  readonly route: HarnessExecutionRoute;
  readonly isPersistentOar: boolean;
  readonly oarBinding: OarProviderBinding | undefined;
  readonly sandboxMode: HarnessSandboxMode | undefined;
  readonly permissionMode: RuntimePermissionMode | undefined;
  readonly interactionMode: 'default' | 'plan';
  readonly reqConversationId: string | undefined;
  readonly forceFreshSession: boolean;
  readonly args: string[];
  readonly effectiveModel: ExtractedEffectiveModel;
}

let cachedBuiltinPlanRegistry: HarnessDriverRegistry | null = null;

/** Resolves a provider execution plan (route, normalized modes, argv, effective model) via `HarnessDriverRegistry`. */
export function resolveHarnessExecutionPlan(
  input: ResolveHarnessExecutionPlanInput,
  registry: HarnessDriverRegistry = (cachedBuiltinPlanRegistry ??= createHarnessDriverRegistry()),
): HarnessExecutionPlan {
  const { spec } = input;
  const useTemplateOverride =
    Boolean(input.hasCustomArgsTemplate) ||
    (spec.provider === 'agy' && spec.promptMode !== 'stdin') ||
    (spec.provider === 'mock' && Boolean(input.hasCustomBinOverride));
  const explicitFallbackDriver =
    spec.provider === 'agy' && input.env?.LEAF_HARNESS_DRIVER?.trim().toLowerCase() === 'agy-stream-json'
      ? 'agy-stream-json'
      : undefined;
  const driverLookup = explicitFallbackDriver ?? spec.provider;
  const resolvedDriver = useTemplateOverride ? undefined : registry.resolve(driverLookup);
  const resolvedBinding = useTemplateOverride ? undefined : registry.getBinding(driverLookup);
  const oarBinding = resolvedBinding && isOarProviderBinding(resolvedBinding) ? resolvedBinding : undefined;
  const route: HarnessExecutionRoute =
    spec.provider === 'mock' && !input.hasCustomBinOverride ? 'mock'
      : oarBinding ? 'oar'
        : !useTemplateOverride && resolvedDriver?.id === 'agy-stream-json' ? 'agy' : 'cli-template';

  const rawMode = input.mode ?? 'auto';
  const isPlanMode = rawMode === 'plan';
  const isReadOnlyMode = input.sandboxMode === 'read_only' || input.readOnly === true;
  const isAgyReadOnly = route === 'agy' && (isReadOnlyMode || isPlanMode);
  const sandboxMode: HarnessSandboxMode | undefined = isReadOnlyMode ? 'read_only' : (input.sandboxMode ?? (rawMode === 'full_access' ? 'full_access' : undefined));
  const permissionMode: RuntimePermissionMode | undefined = isPlanMode ? undefined
    : rawMode === 'supervised' ? 'supervised'
      : isAgyReadOnly ? undefined
        : rawMode === 'accept-edits' || rawMode === 'accept_edits' ? 'accept_edits'
          : isReadOnlyMode ? 'auto' : sandboxMode === 'full_access' ? 'full_access' : 'auto';
  const interactionMode: 'default' | 'plan' = (isPlanMode || isAgyReadOnly) ? 'plan' : 'default';
  const reqConversationId = typeof input.conversationId === 'string' && input.conversationId.trim() ? input.conversationId.trim() : undefined;
  const forceFreshSession = input.forceFreshSession === true || input.conversationId === null;

  const args: string[] =
    route === 'mock' ? []
      : route === 'agy' ? buildAgyCliArgs({ resumeSessionId: reqConversationId, model: input.model, effort: input.effort, sandboxMode, permissionMode, interactionMode, extraArgs: input.extraArgs })
        : route === 'oar' ? (() => {
            const rawExtra = [...(input.extraArgs ?? [])];
            if (oarBinding?.runtimeId === 'claude' && (isReadOnlyMode || isPlanMode)) {
              const clamped = clampClaudeReadOnlyTokens(rawExtra);
              // Leave implicit read_only permissions to the bridge. An explicit
              // plan must stay in Claude's plan mode even through execd.
              if (!clamped.hasPermMode && isPlanMode) clamped.args.push('--permission-mode', 'plan');
              return clamped.args;
            }
            if (oarBinding?.runtimeId === 'codex' && (isReadOnlyMode || isPlanMode)) {
              return clampCodexReadOnlyTokens(rawExtra, { stripSandboxFlags: true }).args;
            }
            if (oarBinding?.runtimeId === 'antigravity' && (isReadOnlyMode || isPlanMode)) {
              return clampAgyReadOnlyTokens(rawExtra).args;
            }
            return rawExtra;
          })()
          : buildCliProviderArgs(spec, {
              prompt: input.prompt, cwd: input.cwd, model: input.model, conversationId: reqConversationId,
              effort: input.effort, mode: input.mode, sandboxMode, readOnly: isReadOnlyMode,
              goals: input.goals, subagents: input.subagents, vars: input.vars,
              additionalWritableDirs: input.additionalWritableDirs, extraArgs: input.extraArgs, env: input.env,
            });
  const effectiveModel: ExtractedEffectiveModel =
    route === 'mock' ? {}
      : route === 'oar' && oarBinding ? (() => { const m = normalizeOarModelName(oarBinding.runtimeId, input.model); return m ? { model: m, candidateModels: [m] } : {}; })()
        : extractEffectiveModelFromArgs(args, spec.modelFlag);

  return { route, isPersistentOar: route === 'oar', oarBinding, sandboxMode, permissionMode, interactionMode, reqConversationId, forceFreshSession, args, effectiveModel };
}

export interface CreateDriverForExecutionPlanOptions {
  readonly driverEnv: NodeJS.ProcessEnv;
  readonly spawner: ProcessSpawner;
  readonly launchWrapper?: ProcessLaunchWrapper;
  readonly cancelGraceMs: number;
  readonly isolateTmpDir?: boolean;
  readonly persistentStdin?: boolean;
  /** True when `spec.bin` came from an explicit caller override (e.g. `customSpec.bin`) and must take precedence over env vars. */
  readonly explicitBin?: boolean;
}

function resolveNonDefaultDriverBin(
  provider: string,
  specBin: string,
  defaultBin: string,
  opts: Pick<CreateDriverForExecutionPlanOptions, 'driverEnv' | 'launchWrapper' | 'explicitBin'>,
): string | undefined {
  const trimmed = specBin.trim();
  if (!trimmed) return undefined;
  if (opts.explicitBin) return trimmed;
  if (trimmed !== defaultBin) return trimmed;
  // Preserve bare default bin when a launchWrapper (e.g. execd SandboxProcessSpawner with empty driverEnv)
  // supplies PATH later, unless driverEnv already defines an explicit provider bin env var.
  if (opts.launchWrapper && !opts.driverEnv.PATH?.trim() && !resolveCliProviderBinFromEnv(provider, opts.driverEnv)) {
    return trimmed;
  }
  return undefined;
}

/** Instantiates the concrete `HarnessDriver` for a resolved `HarnessExecutionPlan`. */
export function createHarnessDriverForPlan(
  plan: HarnessExecutionPlan,
  spec: CliProviderSpec,
  opts: CreateDriverForExecutionPlanOptions,
): HarnessDriver {
  if (plan.route === 'mock') return new MockHarnessDriver();
  if (plan.route === 'agy') {
    const explicitBin = resolveNonDefaultDriverBin(spec.provider, spec.bin, 'agy', opts);
    return new AgyStreamJsonDriver({
      ...(explicitBin ? { bin: explicitBin } : {}),
      defaultEnv: opts.driverEnv,
      spawner: opts.spawner,
      cancelGraceMs: opts.cancelGraceMs,
      persistentStdin: opts.persistentStdin,
    });
  }
  if (plan.route === 'oar' && plan.oarBinding) {
    const defaultBin = plan.oarBinding.installation?.defaultBin ?? plan.oarBinding.runtimeId;
    const explicitBin = resolveNonDefaultDriverBin(spec.provider, spec.bin, defaultBin, opts);
    return createOarDriverFromBinding(plan.oarBinding, {
      ...(explicitBin ? { bin: explicitBin } : {}),
      defaultEnv: opts.driverEnv,
      launchWrapper: opts.launchWrapper,
      cancelGraceMs: opts.cancelGraceMs,
      isolateTmpDir: opts.isolateTmpDir ?? false,
    });
  }
  return createTemplateCliDriver({ spec, args: plan.args, defaultEnv: opts.driverEnv, spawner: opts.spawner, cancelGraceMs: opts.cancelGraceMs });
}

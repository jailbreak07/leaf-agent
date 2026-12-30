// HarnessDriverRegistry: driver registration by ID & aliases, protocol bindings, resolution, and capability probing.

import { parseCliPrefixFromModel, parseTestForceDriver } from '../../../../platform/src/index.ts';
import type {
  DriverInstallation,
  HarnessCapabilities,
  HarnessDriver,
  ProviderBinding,
  ProviderProtocolId,
} from '../../contracts/driver.ts';
import {
  createOarDriverFromBinding,
  isOarProviderBinding,
  type OarBaseDriverOptions,
} from '../../oar/index.ts';
import { isMockDriverRequested } from '../mock-driver.ts';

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

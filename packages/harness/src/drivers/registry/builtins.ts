// Built-in driver registry factory and OAR/CLI option composition.

import type { HarnessDriver } from '../../contracts/driver.ts';
import {
  BUILTIN_OAR_PROVIDER_BINDINGS,
  type OarAcpDriverOptions,
  type OarBaseDriverOptions,
  type OarClaudeDriverOptions,
  type OarCodexDriverOptions,
} from '../../oar/index.ts';
import {
  AgyStreamJsonDriver,
  type AgyStreamJsonDriverOptions,
} from '../agy-stream-json.ts';
import {
  BUILTIN_CLI_PROVIDER_SPECS,
  TemplateCliDriver,
  type TemplateCliDriverOptions,
} from '../cli-template.ts';
import {
  MockHarnessDriver,
  type MockHarnessDriverOptions,
} from '../mock-driver.ts';
import {
  HarnessDriverRegistry,
  type ProviderBindingFactory,
  type RegistryBindingEntry,
} from './driver-registry.ts';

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

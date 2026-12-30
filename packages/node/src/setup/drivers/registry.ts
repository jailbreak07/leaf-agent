// RuntimeDriverRegistry and descriptor-driven default driver assembly.

import { defaultDrivers } from '@leaf/platform/provider-descriptors';
import { lookupBinaryOnPath } from '../../scan/platform-paths.ts';
import { createCursorDriver, createLocalModelDriver, type LocalDriverDeps } from '../local-drivers.ts';
import type { RuntimeDriver } from '../types.ts';
import { agyExecuteAdapter } from './cli-agy.ts';
import { claudeExecuteAdapter } from './cli-claude.ts';
import { codexExecuteAdapter } from './cli-codex.ts';
import type {
  CliDriverDescriptor,
  CliDriverSpec,
  CliExecuteAdapterId,
  CliExecuteAdapterSpec,
  DefaultDriverDescriptor,
  DesktopAppDriverDescriptor,
} from './cli-contracts.ts';
import { geminiExecuteAdapter } from './cli-gemini.ts';
import { buildDiscoveryContext, defaultPathExists } from './command-probe.ts';
import { createOfficialCliDriver } from './official-cli-driver.ts';

const CLI_EXECUTE_ADAPTERS: Readonly<Record<CliExecuteAdapterId, CliExecuteAdapterSpec>> = {
  claude: claudeExecuteAdapter,
  codex: codexExecuteAdapter,
  gemini: geminiExecuteAdapter,
  agy: agyExecuteAdapter,
};

function buildCliDriverSpec(descriptor: CliDriverDescriptor): CliDriverSpec {
  return {
    id: descriptor.id,
    label: descriptor.driverLabel,
    binaryName: descriptor.binaryName,
    sandboxModes: descriptor.sandboxModes,
    supportsSessionResume: descriptor.supportsSessionResume,
    ...CLI_EXECUTE_ADAPTERS[descriptor.executeAdapter],
  };
}

export class RuntimeDriverRegistry {
  readonly #drivers = new Map<string, RuntimeDriver>();

  constructor(initialDrivers: readonly RuntimeDriver[] = []) {
    for (const driver of initialDrivers) {
      this.register(driver);
    }
  }

  register(driver: RuntimeDriver): this {
    this.#drivers.set(driver.id, driver);
    return this;
  }

  get(id: string): RuntimeDriver | undefined {
    return this.#drivers.get(id);
  }

  has(id: string): boolean {
    return this.#drivers.has(id);
  }

  list(): RuntimeDriver[] {
    return [...this.#drivers.values()];
  }
}

const CLI_DRIVER_FACTORIES: Readonly<
  Record<CliExecuteAdapterId, (descriptor: CliDriverDescriptor) => RuntimeDriver>
> = {
  claude: (descriptor) => createOfficialCliDriver(buildCliDriverSpec(descriptor)),
  codex: (descriptor) => createOfficialCliDriver(buildCliDriverSpec(descriptor)),
  gemini: (descriptor) => createOfficialCliDriver(buildCliDriverSpec(descriptor)),
  agy: (descriptor) => createOfficialCliDriver(buildCliDriverSpec(descriptor)),
};

const DESKTOP_APP_DRIVER_FACTORIES: Readonly<
  Record<DesktopAppDriverDescriptor['id'], (descriptor: DesktopAppDriverDescriptor, deps: LocalDriverDeps) => RuntimeDriver>
> = {
  cursor: (descriptor, deps) => createCursorDriver(deps, descriptor),
};

function createDefaultDriverFromDescriptor(
  descriptor: DefaultDriverDescriptor,
  localDeps: LocalDriverDeps,
): RuntimeDriver {
  switch (descriptor.kind) {
    case 'cli':
      return CLI_DRIVER_FACTORIES[descriptor.executeAdapter](descriptor);
    case 'local_model':
      return createLocalModelDriver(descriptor, localDeps);
    case 'desktop_app':
      return DESKTOP_APP_DRIVER_FACTORIES[descriptor.id](descriptor, localDeps);
  }
}

export function createDefaultRuntimeDriverRegistry(): RuntimeDriverRegistry {
  const localDeps: LocalDriverDeps = {
    buildContext: buildDiscoveryContext,
    defaultPathExists,
    lookupBinary: lookupBinaryOnPath,
  };
  return new RuntimeDriverRegistry(
    defaultDrivers.map((descriptor) => createDefaultDriverFromDescriptor(descriptor, localDeps)),
  );
}

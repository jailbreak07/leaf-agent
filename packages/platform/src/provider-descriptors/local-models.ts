// The runtime badge needs these descriptors before the settings catalog loads.
import { freezeCatalog, type Preset, type ProviderAliases } from './shared.ts';

const localEndpoint = <P extends string>(port: P) => {
  const defaultOrigin = `http://127.0.0.1:${port}` as const;
  return { port, defaultOrigin, baseUrl: `${defaultOrigin}/v1` } as const;
};

interface LocalModel extends Preset {
  readonly kind: 'local_model';
  readonly desktopRuntime: string;
  readonly runtimeId: string;
  readonly driverOrder: number;
  readonly hostEnv: string;
  readonly port: string;
  readonly defaultOrigin: string;
  readonly storageKind: 'custom';
  readonly verifyKind: string;
  readonly modelsPath: string;
  readonly listKey: 'models' | 'data';
  readonly modelField: 'name' | 'id';
  readonly invokeStrategy: 'ollama' | 'lmstudio';
  readonly sandboxModes: readonly ['read_only'];
  readonly aliasesByInput: ProviderAliases & {
    readonly placeholder: readonly string[];
    readonly legacyCli: readonly string[];
    readonly billing: readonly string[];
    readonly remoteDriver: readonly string[];
  };
}

export const localModels = freezeCatalog([
  {
    kind: 'local_model', id: 'ollama', label: 'Ollama', desktopRuntime: 'ollama', runtimeId: 'rt-ollama',
    driverOrder: 5, hostEnv: 'OLLAMA_HOST', ...localEndpoint('11434'),
    modelsPath: '/api/tags', listKey: 'models', modelField: 'name', invokeStrategy: 'ollama', sandboxModes: ['read_only'],
    storageKind: 'custom', verifyKind: 'ollama', protocol: 'openai', presetOrder: 9, recommendedModels: [],
    aliasesByInput: {
      providerKeys: ['ollama'], settingsSlot: ['ollama'], apiTarget: ['ollama'], modelPrefix: ['ollama'], apiEngine: [], gatewayVerify: ['ollama'],
      placeholder: ['ollama'], legacyCli: ['cli-ollama'], billing: ['ollama'], remoteDriver: [],
    },
    env: { allowNamedVariants: true, names: ['OLLAMA_API_KEY'], allowedHostSuffixes: ['ollama.com'], allowLoopback: true },
  },
  {
    kind: 'local_model', id: 'lmstudio', label: 'LM Studio', desktopRuntime: 'lm_studio', runtimeId: 'rt-lmstudio',
    driverOrder: 6, hostEnv: 'LMSTUDIO_HOST', ...localEndpoint('1234'),
    modelsPath: '/v1/models', listKey: 'data', modelField: 'id', invokeStrategy: 'lmstudio', sandboxModes: ['read_only'],
    storageKind: 'custom', verifyKind: 'lmstudio', protocol: 'openai', presetOrder: 10, recommendedModels: [],
    aliasesByInput: {
      providerKeys: ['lmstudio', 'lm_studio', 'lm-studio'], settingsSlot: ['lmstudio', 'lm_studio'], apiTarget: ['lmstudio', 'lm-studio'],
      modelPrefix: ['lmstudio', 'lm_studio'], apiEngine: [], gatewayVerify: ['lmstudio', 'lm_studio', 'lm-studio'],
      placeholder: ['lm-studio'], legacyCli: [], billing: ['lmstudio', 'lm-studio', 'lm_studio'], remoteDriver: ['lm-studio'],
    },
    env: { allowNamedVariants: true, names: ['LMSTUDIO_API_KEY'], allowedHostSuffixes: [], allowLoopback: true },
  },
] as const satisfies readonly LocalModel[]);

export type LocalModelDescriptor = (typeof localModels)[number];
export type DesktopLocalRuntime = LocalModelDescriptor['desktopRuntime'];
export type LocalModelId = LocalModelDescriptor['id'];
export type LocalModelRuntimeId = LocalModelDescriptor['runtimeId'];
/** Receipts and capacity limits require exact IDs. Desktop aliases are resolved separately. */
export function isLocalModelId(value: unknown): value is LocalModelId {
  return localModels.some(row => row.id === value);
}

export function localModelById(id: LocalModelId): LocalModelDescriptor;
export function localModelById(id: unknown): LocalModelDescriptor | undefined;
export function localModelById(id: unknown): LocalModelDescriptor | undefined {
  return typeof id === 'string' ? localModels.find(row => row.id === id) : undefined;
}

export function localModelByPlaceholder(value: unknown): LocalModelDescriptor | undefined {
  return typeof value === 'string'
    ? localModels.find(row => row.aliasesByInput.placeholder.some(alias => alias === value))
    : undefined;
}

export function isLocalModelPlaceholderKey(value: unknown): boolean {
  return localModelByPlaceholder(value) !== undefined;
}

export function localModelByLegacyCli(value: unknown): LocalModelDescriptor | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  return localModels.find(row => row.aliasesByInput.legacyCli.some(alias => alias === normalized));
}

/** Remote dispatch and advertised slots use the same non-CLI runtime IDs. */
export function isApiOrLocalRuntime(id: string): boolean {
  return id === 'api' || isLocalModelId(id);
}

export function localModelByRuntime(runtime: string): LocalModelDescriptor | undefined {
  return localModels.find(row => row.desktopRuntime === runtime);
}

/** Resolve a local model descriptor from a persisted/runtime-facing identifier.
 * Unknown values intentionally return undefined so callers can fail closed instead
 * of silently treating a new runtime as LM Studio.
 */
export function localModelByRuntimeId(raw: unknown): LocalModelDescriptor | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim().toLowerCase();
  return localModels.find(row => row.runtimeId === value || row.desktopRuntime === value || row.id === value || row.aliasesByInput.gatewayVerify.some(alias => alias === value));
}

export function localModelRuntimeId(raw: unknown): LocalModelRuntimeId | undefined {
  return localModelByRuntimeId(raw)?.runtimeId as LocalModelRuntimeId | undefined;
}

export function localModelDefaultBaseUrl(raw: unknown): string | undefined {
  return localModelByRuntimeId(raw)?.baseUrl;
}

/** Port lookup alone never establishes whether a host is local or trusted. */
export function localModelByPort(port: string): LocalModelDescriptor | undefined {
  return localModels.find(row => row.port === port);
}

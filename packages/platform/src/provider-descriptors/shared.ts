export function freezeCatalog<const T>(data: T): T {
  if (data && typeof data === 'object' && !Object.isFrozen(data)) {
    for (const child of Object.values(data)) freezeCatalog(child);
    Object.freeze(data);
  }
  return data;
}

export interface VendorEnv {
  readonly names: readonly string[];
  /** Explicit opt-in to the legacy numbered/suffixed key syntax. */
  readonly allowNamedVariants?: boolean;
  readonly allowedHostSuffixes: readonly string[];
  readonly gatewayHostSuffixes?: readonly string[];
  readonly baseUrlEnvs?: readonly string[];
  readonly allowLoopback?: boolean;
}

export interface ProviderAliases {
  readonly providerKeys: readonly string[];
  readonly settingsSlot: readonly string[];
  readonly apiTarget: readonly string[];
  readonly modelPrefix: readonly string[];
  readonly apiEngine: readonly string[];
  readonly gatewayVerify: readonly string[];
}

export interface Preset {
  readonly id: string;
  readonly label: string;
  readonly presetOrder: number;
  readonly protocol: 'openai' | 'anthropic';
  readonly baseUrl: string;
  readonly recommendedModels: readonly string[];
  readonly env: VendorEnv;
}

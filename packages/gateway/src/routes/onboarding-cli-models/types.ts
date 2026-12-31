import {
  CLI_PROBE_DEFAULT_TIMEOUT_MS,
  CLI_PROBE_INSTALLATION_SUB_TIMEOUT_MS,
  CLI_PROBE_SLOW_CLI_TIMEOUT_MS,
  CLI_PROBE_SLOW_INSTALLATION_SUB_TIMEOUT_MS,
  getCliProbeProfile,
  type CanonicalCliCatalogId,
  type PassiveCliModelOption,
} from '../../../../node/src/index.ts';
import type { CliAccountUsage } from '../../../../platform/src/index.ts';

export type CliModelCatalogOption = PassiveCliModelOption;

export interface CliModelsProbeRequest {
  readonly cliId: CanonicalCliCatalogId;
  readonly workspaceDir?: string;
  readonly binaryPath?: string;
  readonly refresh?: boolean;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
}

export interface CliModelsProbeResult {
  readonly ok: boolean;
  readonly cliId: CanonicalCliCatalogId;
  readonly source: 'live' | 'local_config' | 'curated' | 'none';
  readonly subscriptionType?: string;
  readonly accountUsage?: CliAccountUsage;
  readonly subscriptionExpiresAt?: string;
  readonly authState: 'authenticated' | 'unauthenticated' | 'unknown';
  readonly installationState?: 'available' | 'unsupported' | 'not_found';
  readonly installationCode?: string;
  readonly version?: string | null;
  readonly binaryPath?: string | null;
  readonly defaultModel: string | null;
  readonly models: readonly CliModelCatalogOption[];
  readonly preview?: boolean;
  readonly cached: boolean;
  readonly cacheSource?: 'memory' | 'disk' | 'none';
  readonly binaryFingerprint?: string | null;
  readonly timedOut?: boolean;
  readonly diagnosticHints?: readonly string[];
  readonly latencyMs: number;
  readonly note?: string;
}

export type GatewayCliModelsProber = (
  req: CliModelsProbeRequest,
) => Promise<Partial<CliModelsProbeResult> | null>;

export interface SharedShortCliProbeCacheEntry {
  readonly cliId: CanonicalCliCatalogId;
  readonly fingerprint: string;
  readonly binaryPath: string;
  readonly authState: 'authenticated';
  readonly catalogOrigin: 'oar_acp' | 'cli_models_tsv';
  readonly version: string | null;
  readonly subscriptionType?: string;
  readonly subscriptionExpiresAt?: string;
  readonly accountUsage?: CliAccountUsage;
  readonly locator?: string | null;
  readonly models: readonly CliModelCatalogOption[];
  readonly defaultModel: string | null;
  readonly verifiedAt: number;
  readonly seq: number;
  readonly expiresAt: number;
}

export interface WarmCliCatalogHarness {
  readonly name: string;
  readonly path?: string | null;
  readonly found: boolean;
}

export interface WarmCliCatalogsOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly settings?: Record<string, unknown> | null;
  readonly harnesses?: readonly WarmCliCatalogHarness[];
  readonly probeCliModels?: GatewayCliModelsProber;
  readonly cachePath?: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly platform?: NodeJS.Platform;
}

export const DEFAULT_CLI_MODELS_TIMEOUT_MS = CLI_PROBE_DEFAULT_TIMEOUT_MS;
export const SLOW_CLI_MODELS_TIMEOUT_MS = CLI_PROBE_SLOW_CLI_TIMEOUT_MS;
export const MAX_CLI_MODELS_TIMEOUT_MS = CLI_PROBE_SLOW_CLI_TIMEOUT_MS;
export const MIN_CLI_MODELS_TIMEOUT_MS = 500;
export const PREFLIGHT_MAX_AGE_MS = 60_000;
export const SHARED_SHORT_CLI_PROBE_TTL_MS = 30_000;
export const CLI_MODELS_UNKNOWN_CACHE_TTL_MS = 30_000;
export const CLI_MODELS_CACHE_TTL_MS = 5 * 60 * 1_000;
export const INSTALLATION_SUB_TIMEOUT_MS = CLI_PROBE_INSTALLATION_SUB_TIMEOUT_MS;
export const SLOW_CLI_INSTALLATION_SUB_TIMEOUT_MS = CLI_PROBE_SLOW_INSTALLATION_SUB_TIMEOUT_MS;

export function resolveEffectiveCliModelsTimeoutMs(
  cliId: CanonicalCliCatalogId,
  requestedTimeoutMs?: number,
): number {
  const profile = getCliProbeProfile(cliId);
  const defaultMs = profile?.defaultTimeoutMs ?? DEFAULT_CLI_MODELS_TIMEOUT_MS;
  const candidate =
    typeof requestedTimeoutMs === 'number' && Number.isFinite(requestedTimeoutMs)
      ? Math.floor(requestedTimeoutMs)
      : defaultMs;
  return Math.min(MAX_CLI_MODELS_TIMEOUT_MS, Math.max(MIN_CLI_MODELS_TIMEOUT_MS, candidate));
}

export function resolveInstallationSubTimeoutMs(
  cliId: CanonicalCliCatalogId,
  totalTimeoutMs: number,
): number {
  const profile = getCliProbeProfile(cliId);
  const subCap = profile?.installationSubTimeoutMs ?? INSTALLATION_SUB_TIMEOUT_MS;
  return Math.min(totalTimeoutMs, subCap);
}

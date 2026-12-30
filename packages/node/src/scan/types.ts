// Types for passive read-only local node capability discovery and reference-only config store.

import type { CliFamilyDescriptor, LocalModelId } from '@leaf/platform/provider-descriptors';

export type CapabilityTier =
  | 'tier1Safe'
  | 'tier2LocalCredentials'
  | 'tier3PrimaryBrowser'
  | 'tier4DesktopControl';

export interface TierEnablementConfig {
  tier1Safe: boolean;
  tier2LocalCredentials: boolean;
  tier3PrimaryBrowser: boolean;
  tier4DesktopControl: boolean;
}

export interface CodingCliModelOptionDiscovery {
  id: string;
  label?: string;
  isDefault?: boolean;
  source: 'live' | 'local_config' | 'curated';
  effortLevels?: readonly string[];
  disabledReason?: string;
}

export type CodingCliAuthStatus = 'authenticated' | 'unauthenticated' | 'unknown';

export interface CodingCliDiscovery {
  id: CliFamilyDescriptor['id'];
  binaryName: string;
  found: boolean;
  binaryPath: string | null;
  /**
   * Backward-compatible readiness boolean: `true` ONLY when `authStatus === 'authenticated'`
   * (confirmed via official CLI read-only status subcommand).
   * Strictly NEVER reads/parses third-party credential files or queries OS Keychain.
   */
  hasCredentialFile: boolean;
  /**
   * Honest authentication status from zero-credential-read probing:
   * - `'authenticated'`: confirmed via official CLI status subcommand
   * - `'unauthenticated'`: confirmed signed out by official CLI status subcommand
   * - `'unknown'`: binary discovered (or absent) without reading third-party credential files or OS Keychain
   */
  authStatus: CodingCliAuthStatus;
  /** Reference-only auth source kind when detected (never contains secret values). */
  credentialKind?: 'cli_probe';
  /** Human-readable non-secret reference locator (e.g. `official CLI (codex login status)`). */
  credentialLocator?: string;
  tier: CapabilityTier;
  /** Passive L0 non-secret default model read from local CLI config (<5ms), or null if unset. */
  configuredModel?: string | null;
  /** Immediate L0 + L2 candidate models for first-paint dropdowns (refined asynchronously by L1). */
  suggestedModels?: CodingCliModelOptionDiscovery[];
  /**
   * True when a companion IDE installation (e.g. Antigravity IDE) is detected on this host.
   * Kept strictly separate from `found` (standalone CLI binary) and `hasCredentialFile` (CLI auth status).
   */
  ideDetected?: boolean;
  /** The standalone gemini command was found while agy was missing. */
  geminiCliDetected?: boolean;
  /** Passive path to the detected companion IDE install or profile directory (zero secret reading). */
  ideInstallPath?: string | null;
  /** Optional plain-language diagnostic note (e.g. IDE installed without standalone CLI). */
  detectionNote?: string;
}

export interface LocalModelEndpointDiscovery {
  provider: LocalModelId;
  baseUrl: string;
  reachable: boolean;
  models: string[];
  latencyMs: number;
  error?: string;
  tier: CapabilityTier;
}

export interface DesktopCapabilityDescriptor {
  id: string;
  label: string;
  platform: NodeJS.Platform;
  available: boolean;
  requiresPermission: boolean;
  tier: CapabilityTier;
  notes?: string;
}

export interface NodeScanSummary {
  schemaVersion: 1;
  scannedAt: number;
  durationMs: number;
  platform: NodeJS.Platform;
  arch: string;
  hostName: string;
  codingClis: CodingCliDiscovery[];
  localModels: LocalModelEndpointDiscovery[];
  desktopCapabilities: DesktopCapabilityDescriptor[];
  errors: string[];
}

export interface NodeCapabilitySummary {
  codingClis: Array<{
    id: string;
    found: boolean;
    hasCredentialFile: boolean;
    authStatus?: CodingCliAuthStatus;
    ideDetected?: boolean;
  }>;
  localModels: Array<{ provider: string; reachable: boolean; models: string[] }>;
  desktopCapabilities: string[];
}

export interface NodeCapabilitiesConfig {
  schemaVersion: 1;
  updatedAt: number;
  manifestRev: number;
  maxConcurrency: number;
  tiers: TierEnablementConfig;
  enabledCapabilities: string[];
  summary: NodeCapabilitySummary;
}

export type FetchLike = (
  input: string | URL,
  init?: {
    method?: string;
    redirect?: 'follow' | 'error' | 'manual';
    body?: string;
    signal?: AbortSignal;
    headers?: Record<string, string>;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface CliAuthStatusProbeRequest {
  cliId: CodingCliDiscovery['id'];
  binaryPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  timeoutMs: number;
}

export interface CliAuthStatusProbeOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type CliAuthStatusProber = (
  req: CliAuthStatusProbeRequest,
) => CliAuthStatusProbeOutput | null;

export interface NodeScanOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  hostName?: string;
  timeoutMs?: number;
  localModelTimeoutMs?: number;
  skipLocalModels?: boolean;
  fetchFn?: FetchLike;
  localModelBaseUrls?: Partial<Record<LocalModelId, string>>;
  ollamaBaseUrl?: string;
  lmStudioBaseUrl?: string;
  /**
   * Include OS-level system directories (e.g. `/Applications/Antigravity.app`, `/opt/Antigravity`).
   * Defaults to `true`; set `false` explicitly in isolated tests.
   */
  includeSystemDirs?: boolean;
  /**
   * Optional test seam for official CLI read-only auth-status subcommand execution
   * (e.g. `claude auth status`, `codex login status`, `agy models`, `opencode auth list`, `devin auth status`).
   * Strictly never reads third-party credential files or queries OS Keychain.
   */
  cliAuthProbe?: CliAuthStatusProber;
  /**
   * Skip invoking official CLI read-only auth-status subcommands (env var name checks still run).
   */
  skipCliAuthProbe?: boolean;
  /**
   * Per-CLI timeout budget in ms for official CLI read-only auth-status subcommands
   * (defaults vary by CLI, explicit overrides are clamped to 50–15000ms).
   */
  cliAuthProbeTimeoutMs?: number;
  /** Overall wall-clock budget for the coding CLI scan. */
  cliScanDeadlineMs?: number;
  /** Preserve the user's provider API keys for local/desktop CLI probes. */
  preserveAmbientProviderKeys?: boolean;
  now?: () => number;
}

/**
 * Adapter bridging `@leaf/node` passive CLI and local-model readiness discovery
 * to `@leaf/desktop/contracts`'s `NodeScanSnapshot` contract.
 */

import fs from 'node:fs';
import { readEnvVar } from '../../../packages/platform/src/index.ts';
import {
  DEFAULT_TIER_CONFIG,
  buildCapabilitySummaryFromScan,
  extractAdvertisedCapabilities,
  resolvePlatformScanEnv,
  type CodingCliDiscovery,
  type LocalModelEndpointDiscovery,
  type NodeCapabilitiesConfig,
  type NodeScanSummary,
} from '../../../packages/node/src/index.ts';
import {
  DESKTOP_UI_CONTRACT_VERSION,
  type CodingCliEntry,
  type CredentialReference,
  type HostPlatform,
  type LocalModelRuntime,
  type NodeScanSnapshot,
} from '../../../packages/platform/src/desktop-contracts/contracts.ts';
import { sanitizeFreeText } from './redact.ts';
import { localModelByRuntimeId, type LocalModelRuntimeId } from '../../../packages/platform/src/provider-descriptors.ts';

const CLI_CANONICAL_IDS: Readonly<Record<CodingCliDiscovery['id'], string>> = {
  claude: 'cli-claude-code',
  codex: 'cli-codex',
  agy: 'cli-antigravity',
  opencode: 'cli-opencode',
  devin: 'cli-devin',
  kimi: 'cli-kimi',
  pi: 'cli-pi',
};

const CLI_DISPLAY_NAMES: Readonly<Record<CodingCliDiscovery['id'], string>> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  agy: 'Antigravity CLI',
  opencode: 'OpenCode',
  devin: 'Devin CLI',
  kimi: 'Kimi Code',
  pi: 'Pi CLI',
};

const CLI_CREDENTIAL_LOCATORS: Readonly<Record<CodingCliDiscovery['id'], CredentialReference>> = {
  claude: { kind: 'oauth_session', locator: 'official CLI (claude auth status)', uploaded: false },
  codex: { kind: 'oauth_session', locator: 'official CLI (codex login status)', uploaded: false },
  agy: { kind: 'oauth_session', locator: 'official CLI (agy verified on demand)', uploaded: false },
  opencode: { kind: 'oauth_session', locator: 'official CLI (opencode verified on demand)', uploaded: false },
  devin: { kind: 'oauth_session', locator: 'official CLI (devin auth status)', uploaded: false },
  kimi: { kind: 'oauth_session', locator: 'official CLI (kimi provider list --json)', uploaded: false },
  pi: { kind: 'oauth_session', locator: 'official CLI (pi auth check --json --no-refresh)', uploaded: false },
};

function dirExistsPassive(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Builds a read-only augmented scan environment for GUI-launched desktop sessions
 * (macOS Finder / Windows shortcuts / Linux launchers) where `process.env.PATH` omits
 * common user/package-manager/IDE CLI directories.
 *
 * Guarantees:
 *  - Never mutates the caller's `env` object
 *  - Preserves all original `PATH` entries in their exact original order (deduplicated)
 *  - Appends ONLY extra canonical CLI directories that actually exist on disk (deduplicated)
 */
export function buildDesktopScanEnv(
  env: NodeJS.ProcessEnv,
  homeDir: string | undefined,
  platform: NodeJS.Platform,
  opts?: { existsDir?: (dirPath: string) => boolean; includeSystemDirs?: boolean },
): NodeJS.ProcessEnv {
  const isWin = platform === 'win32';
  const sep = isWin ? ';' : ':';
  const existsDir = opts?.existsDir ?? dirExistsPassive;
  const normalizeKey = (dir: string): string =>
    isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/';

  const existingRaw = readEnvVar(env, 'PATH', platform) ?? '';
  const existingEntries = existingRaw
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);

  const candidateEnv = resolvePlatformScanEnv(env, homeDir, platform, {
    includeSystemDirs: opts?.includeSystemDirs,
  });
  const candidateEntries = (candidateEnv.PATH ?? '')
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);

  const seen = new Set<string>();
  const merged: string[] = [];

  for (const dir of existingEntries) {
    const key = normalizeKey(dir);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(dir);
  }

  for (const dir of candidateEntries) {
    const key = normalizeKey(dir);
    if (!key || seen.has(key)) continue;
    if (!existsDir(dir)) continue;
    seen.add(key);
    merged.push(dir);
  }

  return {
    ...candidateEnv,
    PATH: merged.join(sep),
  };
}

/**
 * Resolves a reference-only credential descriptor for a coding CLI on macOS, Linux, or Windows.
 * Strictly NEVER reads, stats, copies, or parses third-party OAuth/Cookie/Keychain credential files:
 * returns the official CLI session reference for use after a successful probe.
 */
export function resolveCliCredentialLocator(
  cliId: CodingCliDiscovery['id'],
  _platform: NodeJS.Platform,
  _homeDir?: string,
  _env?: NodeJS.ProcessEnv,
): CredentialReference {
  return CLI_CREDENTIAL_LOCATORS[cliId];
}

export function mapNodePlatformToHostPlatform(platform: NodeJS.Platform): HostPlatform {
  if (platform === 'darwin') return 'macos';
  if (platform === 'win32') return 'windows';
  return 'linux';
}

const ANTIGRAVITY_IDE_ONLY_NOTE =
  '仅检测到 Antigravity IDE，未在 PATH 中找到独立的 agy CLI。Leaf 无法直接复用 IDE 登录态，请安装并登录 agy CLI 后再勾选使用。';
const ANTIGRAVITY_IDE_UNAUTH_CLI_NOTE =
  '检测到 Antigravity IDE，但其登录态无法与 agy CLI 共享；Leaf 不会读取三方凭据文件，请点击验证或先在终端登录 agy CLI。';
const ANTIGRAVITY_IDE_UNKNOWN_CLI_NOTE =
  '检测到 Antigravity IDE 与 agy CLI，暂未确认 agy CLI 的独立登录状态（IDE 登录态不会自动共享给 CLI），可稍后重新检测或在终端确认。';

function mapCodingClis(
  clis: readonly CodingCliDiscovery[],
  platform: NodeJS.Platform,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): CodingCliEntry[] {
  const entries: CodingCliEntry[] = [];
  for (const c of clis) {
    if (!Object.prototype.hasOwnProperty.call(CLI_CANONICAL_IDS, c.id)) continue;
    const id = CLI_CANONICAL_IDS[c.id];
    if (c.found && c.binaryPath !== null) {
      const note =
        c.hasCredentialFile
          ? undefined
          : c.id === 'agy' && c.ideDetected
            ? c.authStatus === 'unauthenticated'
              ? ANTIGRAVITY_IDE_UNAUTH_CLI_NOTE
              : ANTIGRAVITY_IDE_UNKNOWN_CLI_NOTE
            : c.detectionNote
              ? sanitizeFreeText(c.detectionNote)
              : undefined;
      const credential: CredentialReference | null = c.hasCredentialFile
        ? c.credentialLocator
          ? { kind: 'oauth_session', locator: c.credentialLocator, uploaded: false }
          : resolveCliCredentialLocator(c.id, platform, homeDir, env)
        : null;
      entries.push({
        id,
        name: CLI_DISPLAY_NAMES[c.id],
        binaryPath: c.binaryPath,
        version: null,
        readiness: c.hasCredentialFile ? 'ready' : c.authStatus === 'unauthenticated' ? 'needs_sign_in' : 'unknown',
        credential,
        alreadyImported: false,
        ...(c.configuredModel !== undefined ? { configuredModel: c.configuredModel } : {}),
        ...(Array.isArray(c.suggestedModels) && c.suggestedModels.length > 0
          ? { suggestedModels: c.suggestedModels }
          : {}),
        ...(c.ideDetected ? { ideDetected: true, ideInstallPath: c.ideInstallPath ?? null } : {}),
        ...(note ? { note } : {}),
      });
    } else if (c.ideDetected) {
      entries.push({
        id,
        name: c.id === 'agy' ? 'Antigravity IDE' : CLI_DISPLAY_NAMES[c.id],
        binaryPath: c.ideInstallPath ?? '',
        version: null,
        readiness: 'unsupported',
        credential: null,
        alreadyImported: false,
        ideDetected: true,
        ideInstallPath: c.ideInstallPath ?? null,
        note: c.id === 'agy' ? ANTIGRAVITY_IDE_ONLY_NOTE : sanitizeFreeText(c.detectionNote ?? ''),
      });
    }
  }

  return entries;
}

function mapLocalModels(models: readonly LocalModelEndpointDiscovery[]): LocalModelRuntime[] {
	return models.flatMap((m) => {
		const descriptor = localModelByRuntimeId(m.provider);
		if (!descriptor) return [];
		return [{
		id: descriptor.runtimeId as LocalModelRuntimeId,
		runtime: descriptor.desktopRuntime,
		endpoint: m.baseUrl,
    reachable: m.reachable,
    models: m.models.map((name) => ({
      name: sanitizeFreeText(name),
      sizeBytes: 0,
      quantization: null,
      contextLength: null,
		})),
		}];
	});
}

export function buildUiScanSnapshot(opts: {
  scan: NodeScanSummary;
  nodeId: string;
  nodeName: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): NodeScanSnapshot {
  const { scan, nodeId, nodeName, homeDir, env } = opts;
  const warnings = scan.errors.map((e) => sanitizeFreeText(e));
  for (const c of scan.codingClis) {
    if (!c.found && c.ideDetected) {
      const msg =
        c.id === 'agy'
          ? ANTIGRAVITY_IDE_ONLY_NOTE
          : sanitizeFreeText(c.detectionNote ?? `${CLI_DISPLAY_NAMES[c.id]} IDE detected without CLI`);
      if (msg && !warnings.includes(msg)) {
        warnings.push(msg);
      }
    }
  }
  return {
    contractVersion: DESKTOP_UI_CONTRACT_VERSION,
    nodeId,
    nodeName: sanitizeFreeText(nodeName),
    platform: mapNodePlatformToHostPlatform(scan.platform),
    scannedAt: new Date(scan.scannedAt).toISOString(),
    scanLatencyMs: scan.durationMs,
    codingClis: mapCodingClis(scan.codingClis, scan.platform, homeDir, env),
    localModels: mapLocalModels(scan.localModels),
    secretsUploaded: 0,
    warnings,
  };
}

export function buildPersistedNodeCapabilitiesConfig(opts: {
  existing: NodeCapabilitiesConfig | null;
  scan: NodeScanSummary | null;
  localCredentials: boolean;
  maxConcurrency: number;
  nowMs: number;
  hasFullScan?: boolean;
}): NodeCapabilitiesConfig | null {
  const { existing, scan, localCredentials, maxConcurrency, nowMs } = opts;
  // An execution hold can change before discovery. Never publish synthetic scan results.
  const scannedSummary = scan ? buildCapabilitySummaryFromScan(scan) : existing?.summary;
  if (!scannedSummary) return null;
  const summary = opts.hasFullScan === false && existing !== null
    ? { ...scannedSummary, codingClis: existing.summary.codingClis, localModels: existing.summary.localModels }
    : scannedSummary;
  const nextConfig: NodeCapabilitiesConfig = {
    schemaVersion: 1,
    updatedAt: nowMs,
    manifestRev: (existing?.manifestRev ?? 0) + 1,
    maxConcurrency: Math.max(1, Math.trunc(maxConcurrency)),
    tiers: {
      ...DEFAULT_TIER_CONFIG,
      tier2LocalCredentials: localCredentials,
    },
    enabledCapabilities: [],
    summary,
  };
  nextConfig.enabledCapabilities = extractAdvertisedCapabilities(nextConfig);
  return nextConfig;
}

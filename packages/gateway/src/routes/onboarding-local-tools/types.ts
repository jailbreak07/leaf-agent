import type {
  CanonicalCliCatalogId,
  CodingCliDiscovery,
  PassiveCliModelOption,
} from '../../../../node/src/index.ts';
import {
  cliLoginCommand,
  listCliDescriptors,
  type DesktopLocalRuntime,
  type LocalModelRuntimeId,
} from '@leaf/platform/provider-descriptors';

export interface GatewayLocalCodingCliEntry {
  readonly id: CanonicalCliCatalogId;
  readonly name: string;
  readonly binaryPath: string;
  /** Exact terminal command to authenticate this CLI on the scanned host. */
  readonly loginCommand?: string;
  readonly version: string | null;
  readonly readiness: 'ready' | 'needs_sign_in' | 'unknown' | 'unsupported';
  readonly credential: {
    readonly kind: 'oauth_session' | 'file';
    readonly locator: string;
    readonly uploaded: false;
  } | null;
  readonly subscriptionType?: string;
  readonly configuredModel?: string | null;
  readonly suggestedModels?: readonly PassiveCliModelOption[];
  readonly ideDetected?: boolean;
  readonly ideInstallPath?: string | null;
  readonly note?: string;
}

export interface GatewayLocalModelRuntimeEntry {
  readonly id: LocalModelRuntimeId;
  readonly runtime: DesktopLocalRuntime;
  readonly endpoint: string;
  readonly reachable: boolean;
  readonly models: readonly string[];
}

export interface GatewayLocalToolsScanResult {
  readonly ok: true;
  readonly platform: 'macos' | 'windows' | 'linux';
  readonly scannedAt: string;
  readonly scanLatencyMs: number;
  readonly codingClis: readonly GatewayLocalCodingCliEntry[];
  readonly localModels: readonly GatewayLocalModelRuntimeEntry[];
}

export interface GatewayLocalToolsScanOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly refresh?: boolean;
  readonly includeSystemDirs?: boolean;
  readonly skipCliAuthProbe?: boolean;
  /** Defer first-paint model probes only for profiles with no local setup. */
  readonly deferBlankProfiles?: boolean;
  readonly skipLocalModels?: boolean;
  readonly cliAuthProbeTimeoutMs?: number;
  /** Shared wall-clock budget for PATH discovery and all auth probes, including pool homes. */
  readonly cliScanDeadlineMs?: number;
  readonly localModelTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export type GatewayLocalToolsScanner = (
  opts: GatewayLocalToolsScanOptions,
) => Promise<GatewayLocalToolsScanResult>;

// Settings already runs the official CLI checks. Keep only the fields needed for a
// subsequent export or runtime-switch guard, without retaining credentials or model lists.
export type CliSnapshot = Pick<GatewayLocalCodingCliEntry, 'id' | 'name' | 'binaryPath' | 'readiness' | 'version'> & {
  at?: number;
  seq?: number;
};

const CATALOG_CLI_LABELS = Object.freeze(
  Object.fromEntries(
    listCliDescriptors('scan').map((descriptor) => [descriptor.id, descriptor.label]),
  ),
);

function withCliSuffix(label: string): string {
  const trimmed = label.trim();
  return /\bcli$/i.test(trimmed) ? trimmed : `${trimmed} CLI`;
}

export const CLI_DISPLAY_NAMES: Readonly<Record<CodingCliDiscovery['id'], string>> = {
  claude: CATALOG_CLI_LABELS.claude ?? 'Claude Code',
  codex: withCliSuffix(CATALOG_CLI_LABELS.codex ?? 'Codex'),
  agy: withCliSuffix(CATALOG_CLI_LABELS.agy ?? 'Antigravity'),
  opencode: CATALOG_CLI_LABELS.opencode ?? 'OpenCode',
  devin: withCliSuffix(CATALOG_CLI_LABELS.devin ?? 'Devin'),
  kimi: CATALOG_CLI_LABELS.kimi ?? 'Kimi Code',
  pi: withCliSuffix(CATALOG_CLI_LABELS.pi ?? 'Pi'),
};

// Keep these commands in the browser-facing inventory so a detected but
// unauthenticated CLI always has one exact next step. These are intentionally
// the same commands used by `leaf setup --runtime auto`.
export const CLI_LOGIN_COMMANDS: Readonly<Record<CodingCliDiscovery['id'], string>> = Object.freeze(
  Object.fromEntries(
    listCliDescriptors('scan').map((descriptor) => [descriptor.id, cliLoginCommand(descriptor)] as const),
  ),
) as Readonly<Record<CodingCliDiscovery['id'], string>>;

export const ANTIGRAVITY_IDE_ONLY_NOTE =
  '仅检测到 Antigravity 桌面端，缺少独立的 agy 命令行工具。请安装并登录 agy CLI，或直接选用其他已就绪的 CLI。';
export const ANTIGRAVITY_IDE_UNAUTH_CLI_NOTE =
  '检测到 Antigravity CLI 与 IDE，但 agy 尚未完成独立登录（IDE 登录态不会自动共享给 CLI）。请点击「一键登录」或在终端运行 agy acp --login。';
export const ANTIGRAVITY_IDE_UNKNOWN_CLI_NOTE =
  '检测到 Antigravity IDE 与 agy CLI，暂未确认 agy CLI 的独立登录状态（IDE 登录态不会自动共享给 CLI），可稍后重新检测或在终端确认。';
export const CLI_AUTH_UNKNOWN_NOTE =
  '本机鉴权状态探测超时或暂未确认，可稍后重新检测或在终端确认登录状态。';
export const PI_CLI_LOGIN_NOTE =
  '在终端运行 pi auth login <provider>（或启动 pi 输入 /login）完成模型服务商登录，或配置对应 API Key 环境变量';

export function defaultScanBudgetMs(platform: NodeJS.Platform): number {
  return platform === 'win32' ? 10_000 : 15_000;
}

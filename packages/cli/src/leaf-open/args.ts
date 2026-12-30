import { normalizeGatewayConnectUrl, redactSecrets } from '../../../platform/src/index.ts';
import { DATA_DIR_HELP, parseStrictUint } from '../cli-output.ts';
import type { inspectLocalRuntime } from '../local-lifecycle.ts';

export const DEFAULT_OPEN_TIMEOUT_MS = 1_500;
export const MAX_OPEN_TIMEOUT_MS = 15_000;

export const LEAF_OPEN_HELP = `leaf open — Open or focus Leaf Agent workbench for a local project directory

Usage:
  leaf open [dir] [options]

Arguments:
  dir                    Project or repository directory to open (default: current directory)

Options:
  --print-url            Print the resolved Console URL without launching a browser or app
  --dry-run              Preview the resolved workspace and launch target without opening
  --data-dir <dir>       Leaf data directory (${DATA_DIR_HELP})
  --gateway-url <url>    Gateway base URL (default: running local Gateway or LEAF_GATEWAY_URL)
  --timeout-ms <ms>      Runtime & health probe timeout in ms (50–15000, default: 1500)
  --json                 Emit machine-readable JSON output
  -h, --help             Show this help
`;

export interface OpenWorkspaceInfo {
  readonly workspaceDir: string;
  readonly cwd: string;
  readonly relativeCwd?: string;
  readonly isGitRepo: boolean;
  readonly gitBranch?: string;
}

export interface OpenLaunchRequest {
  readonly kind: 'desktop' | 'browser';
  readonly command: string;
  readonly args: readonly string[];
  readonly targetUrl: string;
  readonly platform: NodeJS.Platform;
}

export interface OpenLaunchOutcome {
  readonly ok: boolean;
  readonly headless?: boolean;
  readonly reason?: string;
}

export interface LeafOpenReport {
  readonly schemaVersion: 1;
  readonly ok: true;
  readonly action: 'opened' | 'printed' | 'dry_run' | 'headless_fallback';
  readonly workspaceDir: string;
  readonly cwd: string;
  readonly relativeCwd?: string;
  readonly isGitRepo: boolean;
  readonly gitBranch?: string;
  readonly dataDir: string;
  readonly gatewayUrl: string | null;
  readonly gatewayReachable: boolean;
  readonly desktopAlive: boolean;
  readonly url: string | null;
  readonly deepLink: string | null;
  readonly launcher: {
    readonly kind: 'desktop' | 'browser' | 'none';
    readonly command?: string;
    readonly args?: readonly string[];
    readonly reason?: string;
  };
}

export interface RunLeafOpenCliOptions {
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly homeDir?: string;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly probeGateway?: (gatewayUrl: string, timeoutMs: number) => Promise<{ ok: boolean; detail?: string }>;
  readonly inspectRuntime?: typeof inspectLocalRuntime;
  readonly resolveDesktopBinary?: (desktopPid: number, platform: NodeJS.Platform) => string | null;
  readonly launchTarget?: (req: OpenLaunchRequest) => Promise<OpenLaunchOutcome>;
  readonly lookPathFn?: (bin: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
  readonly bindWorkspace?: (gatewayUrl: string, workspaceDir: string, dataDir: string, env: NodeJS.ProcessEnv) => Promise<void>;
}

export interface ParsedOpenArgs {
  readonly help: boolean;
  readonly asJson: boolean;
  readonly printUrl: boolean;
  readonly dryRun: boolean;
  readonly targetDir?: string;
  readonly dataDir?: string;
  readonly gatewayUrl?: string;
  readonly timeoutMs: number;
}

export class OpenUsageError extends Error {
  readonly exitCode = 2;
}

export class OpenRuntimeError extends Error {
  readonly exitCode = 1;
}

const VALUE_FLAGS = new Set(['data-dir', 'gateway-url', 'url', 'timeout-ms']);

export function parseOpenArgs(argv: readonly string[]): ParsedOpenArgs {
  let help = false;
  let asJson = false;
  let printUrl = false;
  let dryRun = false;
  let dataDir: string | undefined;
  let gatewayUrl: string | undefined;
  let timeoutMs = DEFAULT_OPEN_TIMEOUT_MS;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--json') {
      asJson = true;
      continue;
    }
    if (arg === '--print-url') {
      printUrl = true;
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (arg.startsWith('--') && arg.length > 2) {
      const eqIdx = arg.indexOf('=');
      const key = eqIdx >= 0 ? arg.slice(2, eqIdx) : arg.slice(2);
      if (!VALUE_FLAGS.has(key)) {
        throw new OpenUsageError(`Unknown option for "leaf open": --${key}. Run \`leaf open --help\` for usage.`);
      }
      let value: string;
      if (eqIdx >= 0) {
        value = arg.slice(eqIdx + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('-')) {
          throw new OpenUsageError(`Missing value for --${key}`);
        }
        value = next;
        i += 1;
      }
      const trimmed = value.trim();
      if (!trimmed) {
        throw new OpenUsageError(`Empty value for --${key}`);
      }
      if (key === 'data-dir') {
        dataDir = trimmed;
      } else if (key === 'gateway-url' || key === 'url') {
        if (gatewayUrl && gatewayUrl !== trimmed) {
          throw new OpenUsageError('Cannot specify conflicting --gateway-url and --url');
        }
        gatewayUrl = trimmed;
      } else if (key === 'timeout-ms') {
        const parsed = parseStrictUint(trimmed, 50, MAX_OPEN_TIMEOUT_MS);
        if (parsed === null) {
          throw new OpenUsageError(
            `Invalid --timeout-ms "${value}" (expected integer between 50 and ${MAX_OPEN_TIMEOUT_MS})`,
          );
        }
        timeoutMs = parsed;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      throw new OpenUsageError(`Unknown option for "leaf open": ${arg}. Run \`leaf open --help\` for usage.`);
    }
    positionals.push(arg);
  }

  if (!help && positionals.length > 1) {
    throw new OpenUsageError(`Unexpected extra argument for "leaf open": ${positionals[1]}. Run \`leaf open --help\` for usage.`);
  }

  return {
    help,
    asJson,
    printUrl,
    dryRun,
    ...(positionals[0] !== undefined ? { targetDir: positionals[0] } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(gatewayUrl !== undefined ? { gatewayUrl } : {}),
    timeoutMs,
  };
}

export function validateGatewayBaseUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new OpenUsageError(`Invalid ${label} "${redactSecrets(raw)}" (expected http:// or https:// URL)`);
  }
  const normalized = normalizeGatewayConnectUrl(trimmed);
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new OpenUsageError(`Invalid ${label} "${redactSecrets(raw)}" (expected http:// or https:// URL)`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new OpenUsageError(`${label} protocol must be http: or https: (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new OpenUsageError(`${label} must not embed credentials`);
  }
  if (parsed.search || parsed.hash) {
    throw new OpenUsageError(`${label} must not include query strings or URL fragments`);
  }
  return normalized.replace(/\/+$/, '');
}

export function formatOpenHuman(report: LeafOpenReport): string {
  const gitNote = report.isGitRepo
    ? report.relativeCwd
      ? ` (Git root from ${report.relativeCwd})`
      : ' (Git root)'
    : '';
  if (report.action === 'printed') {
    return `${report.url ?? report.deepLink ?? ''}\n`;
  }
  if (report.action === 'dry_run') {
    const lines = [
      `Dry run — Leaf workbench target for ${report.workspaceDir}${gitNote}`,
      ...(report.url ? [`  URL: ${report.url}`] : []),
      ...(report.desktopAlive && report.deepLink ? [`  Deep link: ${report.deepLink}`] : []),
      `  Launcher: ${report.launcher.kind}${report.launcher.command ? ` (${report.launcher.command})` : ''}${report.launcher.reason ? ` — ${report.launcher.reason}` : ''}`,
    ];
    return `${lines.join('\n')}\n`;
  }
  if (report.action === 'headless_fallback') {
    const lines = [
      `No GUI launcher available (${report.launcher.reason ?? 'headless environment'}). Open this URL in your browser:`,
      `  ${report.url ?? report.deepLink ?? ''}`,
    ];
    return `${lines.join('\n')}\n`;
  }
  const via = report.launcher.kind === 'desktop' ? 'Leaf Desktop' : 'Leaf workbench';
  const lines = [
    `Opened ${via} for ${report.workspaceDir}${gitNote}`,
    ...(report.url ? [`  URL: ${report.url}`] : []),
  ];
  return `${lines.join('\n')}\n`;
}

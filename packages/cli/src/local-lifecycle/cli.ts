// CLI argument parsers and command entrypoints for `leaf status`, `leaf stop`, and `leaf uninstall`.

import {
  cliErrorWriter,
  DATA_DIR_HELP,
  errorMessage,
  parseStrictCliArgs,
  parseStrictUint,
} from '../cli-output.ts';
import { DEFAULT_PROBE_TIMEOUT_MS } from '../local-runtime-state.ts';
import { formatLeafStatusHuman, inspectLeafStatus } from './status.ts';
import { DEFAULT_STOP_TIMEOUT_MS, formatLeafStopHuman, stopLeafLocalRuntime } from './stop.ts';
import { formatLeafUninstallHuman, runLeafUninstall } from './uninstall.ts';

export interface LocalLifecycleCliIo {
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
}

const LEAF_STATUS_HELP = `leaf status — Inspect local Leaf Agent runtime, port, data directory, and worktrees

Usage:
  leaf status [options]

Options:
  --data-dir <dir>       Data directory (default: ${DATA_DIR_HELP})
  --state-db <path>      Override the recorded state database for inspection
  --gateway-url <url>    Explicit Gateway URL to probe /healthz
  --repo <dir>           Additional git repository to scan for worktrees/refs (repeatable)
  --timeout-ms <ms>      Probe timeout in milliseconds (default: ${DEFAULT_PROBE_TIMEOUT_MS})
  --json                 Emit machine-readable JSON output
  -h, --help             Show this help
`;

const LEAF_STOP_HELP = `leaf stop — Safely stop the Leaf Agent runtime on this host

Usage:
  leaf stop [options]

Options:
  --data-dir <dir>       Data directory (default: ${DATA_DIR_HELP})
  --timeout-ms <ms>      Graceful shutdown wait timeout in milliseconds (default: ${DEFAULT_STOP_TIMEOUT_MS})
  --force                Escalate to SIGKILL if graceful shutdown times out
  --json                 Emit machine-readable JSON output
  -h, --help             Show this help
`;

const LEAF_UNINSTALL_HELP = `leaf uninstall — Cleanly remove Leaf Agent local data, cross-repo worktrees, git refs, and temp dirs

Usage:
  leaf uninstall [--dry-run | --apply | --yes] [options]

Options:
  --dry-run              Preview items to be cleaned without deleting anything (default)
  --apply, --yes         Execute cleanup safely (stops running local service first)
  --data-dir <dir>       Data directory (default: ${DATA_DIR_HELP})
  --state-db <path>      Select the database for worktree discovery and managed report cleanup
  --repo <dir>           Additional git repository to scan for managed worktrees and leaf/* refs (repeatable)
  --keep-data            Keep the local data directory and managed reports while cleaning worktrees/refs/tmp
  --force                Archive eligible dirty worktrees under <data-dir>/worktrees before removal
                         Back up ignored files and local secrets separately. New recovery refs are listed.
                         Also discard clean unmerged or dangling managed worktrees and leaf/* branches
                         Unverifiable directories and dirty worktrees outside that scope remain protected
  --json                 Emit machine-readable JSON output
  -h, --help             Show this help
`;

function parseIntStrict(raw: string, flag: string, min: number, max: number): number {
  const n = parseStrictUint(raw, min, max);
  if (n === null) {
    throw new Error(`Invalid integer flag ${flag}=${raw} (expected ${min}..${max})`);
  }
  return n;
}

function validateNonEmptyLifecycleFlags(
  values: Record<string, unknown>,
  cmdLabel: string,
  stderr: (chunk: string) => void,
): boolean {
  for (const [flag, desc] of [
    ['data-dir', 'directory path'],
    ['state-db', 'file path'],
    ['gateway-url', 'URL'],
  ] as const) {
    if (typeof values[flag] === 'string' && !values[flag].trim()) {
      stderr(`${cmdLabel}: --${flag} requires a non-empty ${desc}\n`);
      return false;
    }
  }
  if (Array.isArray(values.repo) && (values.repo as string[]).some((r) => !r.trim())) {
    stderr(`${cmdLabel}: --repo requires a non-empty directory path\n`);
    return false;
  }
  return true;
}

export async function runLeafStatusCli(
  argv: string[],
  io: LocalLifecycleCliIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = cliErrorWriter(argv, io.stderr);
  const parsed = parseStrictCliArgs(argv, 'leaf status', stderr, {
    help: { type: 'boolean', short: 'h', default: false },
    json: { type: 'boolean', default: false },
    'data-dir': { type: 'string' },
    'state-db': { type: 'string' },
    'gateway-url': { type: 'string' },
    repo: { type: 'string', multiple: true },
    'timeout-ms': { type: 'string' },
  });
  if (!parsed) return 2;

  if (parsed.values.help) {
    stdout(LEAF_STATUS_HELP);
    return 0;
  }
  if (!validateNonEmptyLifecycleFlags(parsed.values, 'leaf status', stderr)) {
    return 2;
  }

  let timeoutMs: number | undefined;
  try {
    if (typeof parsed.values['timeout-ms'] === 'string') {
      timeoutMs = parseIntStrict(parsed.values['timeout-ms'], '--timeout-ms', 100, 60_000);
    }
  } catch (err) {
    stderr(`leaf status: ${errorMessage(err)}\n`);
    return 2;
  }

  const report = await inspectLeafStatus({
    dataDir: typeof parsed.values['data-dir'] === 'string' ? parsed.values['data-dir'] : undefined,
    stateDbPath: typeof parsed.values['state-db'] === 'string' ? parsed.values['state-db'] : undefined,
    gatewayUrl: typeof parsed.values['gateway-url'] === 'string' ? parsed.values['gateway-url'] : undefined,
    extraRepos: Array.isArray(parsed.values.repo) ? (parsed.values.repo as string[]) : undefined,
    timeoutMs,
    env: io.env ?? process.env,
    now: io.now?.(),
  });

  if (parsed.values.json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout(formatLeafStatusHuman(report));
  }
  return 0;
}

export async function runLeafStopCli(
  argv: string[],
  io: LocalLifecycleCliIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = cliErrorWriter(argv, io.stderr);
  const parsed = parseStrictCliArgs(argv, 'leaf stop', stderr, {
    help: { type: 'boolean', short: 'h', default: false },
    json: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    'data-dir': { type: 'string' },
    'timeout-ms': { type: 'string' },
  });
  if (!parsed) return 2;

  if (parsed.values.help) {
    stdout(LEAF_STOP_HELP);
    return 0;
  }
  if (!validateNonEmptyLifecycleFlags(parsed.values, 'leaf stop', stderr)) {
    return 2;
  }

  let timeoutMs: number | undefined;
  try {
    if (typeof parsed.values['timeout-ms'] === 'string') {
      timeoutMs = parseIntStrict(parsed.values['timeout-ms'], '--timeout-ms', 100, 120_000);
    }
  } catch (err) {
    stderr(`leaf stop: ${errorMessage(err)}\n`);
    return 2;
  }

  const res = await stopLeafLocalRuntime({
    dataDir: typeof parsed.values['data-dir'] === 'string' ? parsed.values['data-dir'] : undefined,
    timeoutMs,
    force: parsed.values.force === true,
    env: io.env ?? process.env,
    platform: io.platform ?? process.platform,
  });

  if (parsed.values.json) {
    stdout(`${JSON.stringify(res, null, 2)}\n`);
  } else if (res.ok) {
    stdout(formatLeafStopHuman(res));
  } else {
    stderr(formatLeafStopHuman(res));
  }
  return res.ok ? 0 : 1;
}

export async function runLeafUninstallCli(
  argv: string[],
  io: LocalLifecycleCliIo = {},
): Promise<number> {
  const stdout = io.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = cliErrorWriter(argv, io.stderr);
  const parsed = parseStrictCliArgs(argv, 'leaf uninstall', stderr, {
    help: { type: 'boolean', short: 'h', default: false },
    json: { type: 'boolean', default: false },
    'dry-run': { type: 'boolean', default: false },
    apply: { type: 'boolean', default: false },
    yes: { type: 'boolean', short: 'y', default: false },
    force: { type: 'boolean', default: false },
    'keep-data': { type: 'boolean', default: false },
    'data-dir': { type: 'string' },
    'state-db': { type: 'string' },
    repo: { type: 'string', multiple: true },
  });
  if (!parsed) return 2;

  if (parsed.values.help) {
    stdout(LEAF_UNINSTALL_HELP);
    return 0;
  }
  if (!validateNonEmptyLifecycleFlags(parsed.values, 'leaf uninstall', stderr)) {
    return 2;
  }

  const explicitDryRun = parsed.values['dry-run'] === true;
  const applyRequested = parsed.values.apply === true || parsed.values.yes === true;
  if (explicitDryRun && applyRequested) {
    stderr('leaf uninstall: Cannot combine --dry-run with --apply/--yes.\n');
    return 2;
  }

  const report = await runLeafUninstall({
    dataDir: typeof parsed.values['data-dir'] === 'string' ? parsed.values['data-dir'] : undefined,
    stateDbPath: typeof parsed.values['state-db'] === 'string' ? parsed.values['state-db'] : undefined,
    extraRepos: Array.isArray(parsed.values.repo) ? (parsed.values.repo as string[]) : undefined,
    dryRun: !applyRequested,
    force: parsed.values.force === true,
    keepData: parsed.values['keep-data'] === true,
    env: io.env ?? process.env,
    platform: io.platform ?? process.platform,
    now: io.now?.(),
  });

  if (parsed.values.json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout(formatLeafUninstallHuman(report));
  }
  return report.ok ? 0 : 1;
}

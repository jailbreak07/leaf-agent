#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR_HELP,
  NODE_USAGE,
  UP_VALUE_FLAGS,
  errorMessage,
  isMainCliModuleUrl,
  parseLeafMode,
  parseLeafProcessModel,
  resolveCliRuntimeRoot,
  stripUtf8Bom,
} from './cli-meta.ts';
import type { LeafUpOverrides } from './config.ts';

export { parseLeafMode };

export async function startLeafStack(...args: Parameters<typeof import('./up.ts').startLeafStack>) {
  const up = await import('./up.ts');
  return up.startLeafStack(...args);
}

type PlatformCliHelpers = Pick<
  typeof import('../../platform/src/index.ts'),
  'applyGlobalFetchProxyFromEnv' | 'redactSecrets' | 'runPrintEnvSubcommand'
>;

let platformHelpersPromise: Promise<PlatformCliHelpers> | null = null;

function loadPlatformHelpers(): Promise<PlatformCliHelpers> {
  if (!platformHelpersPromise) {
    platformHelpersPromise = import('../../platform/src/index.ts');
  }
  return platformHelpersPromise;
}

interface ParsedArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
  rawFlagNames: Map<string, string>;
  danglingFlags: Set<string>;
}

const BOOLEAN_FLAGS = new Set(['help', 'json', 'version', 'follow']);
const SUBCOMMANDS = new Set([
  'up', 'open', 'run', 'export', 'import', 'status', 'stop', 'uninstall', 'doctor', 'setup', 'node', 'policy', 'settings', 'ctx',
]);
const ALLOWED_UP_FLAGS = new Set([
  'help',
  'json',
  ...UP_VALUE_FLAGS,
]);

class CliUsageError extends Error {
  readonly code = 'CLI_USAGE';
  readonly exitCode = 2;
}

function resolveExitCode(err: unknown): number {
  const code = (err as { exitCode?: unknown } | null)?.exitCode;
  return typeof code === 'number' && Number.isInteger(code) && code >= 1 && code <= 255 ? code : 1;
}

function readLeafVersion(): string {
  const runtimeRoot = resolveCliRuntimeRoot(import.meta.url, '../../..');
  for (const candidate of [
    path.join(runtimeRoot, 'package.json'),
    path.join(runtimeRoot, 'packages', 'cli', 'package.json'),
  ]) {
    try {
      const parsed = JSON.parse(stripUtf8Bom(readFileSync(candidate, 'utf8'))) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // try next candidate
    }
  }
  return '0.1.0';
}

async function writeCliError(
  message: string,
  asJson: boolean,
  event: 'cli.error' | 'cli.fatal' = 'cli.error',
): Promise<void> {
  const { redactSecrets } = await loadPlatformHelpers();
  const clean = redactSecrets(message);
  if (asJson) {
    process.stderr.write(`${JSON.stringify({ event, ts: Date.now(), error: clean })}\n`);
  } else {
    process.stderr.write(`leaf: ${clean}\n`);
  }
}

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  const rawFlagNames = new Map<string, string>();
  const danglingFlags = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--') && arg.length > 2) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        flags.set(key, arg.slice(eqIdx + 1));
        rawFlagNames.set(key, `--${key}`);
      } else {
        const key = arg.slice(2);
        rawFlagNames.set(key, `--${key}`);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next !== undefined && !next.startsWith('-')) {
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, true);
          if (!BOOLEAN_FLAGS.has(key)) danglingFlags.add(key);
        }
      }
    } else if (arg === '-h') {
      flags.set('help', true);
      rawFlagNames.set('help', '-h');
    } else if (arg === '-v' || arg === '-V') {
      flags.set('version', true);
      rawFlagNames.set('version', arg);
    } else if (arg.startsWith('-') && arg.length > 1) {
      const key = arg.slice(1);
      flags.set(key, true);
      rawFlagNames.set(key, arg);
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, flags, rawFlagNames, danglingFlags };
}

function getStringFlag(parsed: ParsedArgs, key: string): string | undefined {
  if (!parsed.flags.has(key)) return undefined;
  const v = parsed.flags.get(key);
  if (parsed.danglingFlags.has(key) || typeof v !== 'string' || v.trim() === '') {
    throw new CliUsageError(`Missing value for --${key}`);
  }
  return v;
}

function getIntFlag(
  parsed: ParsedArgs,
  key: string,
  bounds?: { min?: number; max?: number },
): number | undefined {
  const raw = getStringFlag(parsed, key);
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new CliUsageError(`Invalid integer flag --${key}=${raw}`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (
    !Number.isSafeInteger(value) ||
    (bounds?.min !== undefined && value < bounds.min) ||
    (bounds?.max !== undefined && value > bounds.max)
  ) {
    const range =
      bounds?.min !== undefined && bounds?.max !== undefined
        ? ` (expected integer between ${bounds.min} and ${bounds.max})`
        : bounds?.min !== undefined
          ? ` (expected integer >= ${bounds.min})`
          : '';
    throw new CliUsageError(`Invalid integer flag --${key}=${raw}${range}`);
  }
  return value;
}

function printUpHelp(): void {
  const help = `leaf up — Launch the Leaf Agent local or server stack

Usage:
  leaf up [--mode local|server] [options]

Options:
  --mode <local|server>           Runtime profile (default: LEAF_MODE or local)
  --process-model <inline|multi>  Process topology (local: inline, server: multi)
  --data-dir <dir>                Data directory (${DATA_DIR_HELP})
  --state-db <path>               Path to state.db (default: <data-dir>/state.db)
  --traces-dir <dir>              Path to CAS traces dir (default: <db-dir>/traces)
  --socket <path>                 Path to kernel IPC endpoint (Unix socket or Named Pipe)
  --host <host>                   Gateway bind host (local: 127.0.0.1, server: 0.0.0.0)
  --port <port>                   Gateway bind port (0 for ephemeral, default: 3140)
  --runners <n>                   Number of leaf-runner workers (local: 1, server: 3)
  --startup-timeout-ms <ms>       Startup readiness timeout in ms (default: 15000)
  --shutdown-timeout-ms <ms>      Graceful shutdown timeout in ms (default: 5000)
  --json                          Emit machine-readable JSON lifecycle events
  -h, --help                      Show this help

Precedence: CLI flags > LEAF_* environment variables > <data-dir> config files > defaults.
`;
  process.stdout.write(help);
}

function printOpenHelp(): void {
  const help = `leaf open — Open or focus Leaf Agent workbench for a local project directory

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
  process.stdout.write(help);
}

function printRunHelp(): void {
  const help = `leaf run — Submit a task directly from your terminal bound to the current project workspace

Usage:
  leaf "<task>" [options]
  leaf run "<task>" [options]
  echo "<task>" | leaf run - [options]

Options:
  --cwd <dir>            Project or repository directory to bind (default: current directory)
  --repo <dir>           Alias for --cwd
  --workspace <dir>      Alias for --cwd
  --title <text>         Explicit issue title (default: derived from prompt)
  --priority <level>     Issue priority: 0..3, p0..p3, urgent|high|normal|low (default: 2)
  --issue <Ixxxx>        Send follow-up message to an existing issue instead of creating one
  -f, --follow           Stream live agent replies and status changes until completion or input needed
  --until-reply          Exit 0 once the first agent reply arrives (implies --follow)
  --timeout-ms <ms>      Maximum wait time in ms when using --follow (50–3600000)
  --data-dir <dir>       Leaf data directory (${DATA_DIR_HELP})
  --gateway-url <url>    Gateway base URL (default: running local Gateway or LEAF_GATEWAY_URL)
  --token <secret>       Bearer session/editor token (or LEAF_SESSION_TOKEN / LEAF_EDITOR_TOKEN)
  --passphrase <secret>  Owner passphrase for auth-enabled Gateways (or LEAF_AUTH_PASSPHRASE)
  --json                 Emit machine-readable JSON (NDJSON events when combined with --follow)
  -h, --help             Show this help
`;
  process.stdout.write(help);
}

function printHelp(): void {
  const help = `leaf — Leaf Agent cross-platform runtime launcher & CLI

Usage:
  leaf [--help | -h] [--version | -v]
  leaf "<task>" [--cwd <dir>] [--follow] [--json]
  leaf open [dir] [--print-url] [--dry-run] [--data-dir <dir>] [--gateway-url <url>] [--json]
                                    Open or focus Leaf Agent workbench for the current or target project directory
  leaf run "<task>" [options]       Submit a terminal task bound to the current Git/project workspace

  leaf up [--mode local|server] [options]
    --mode <local|server>           Runtime profile (default: LEAF_MODE or local)
    --process-model <inline|multi>  Process topology (local: inline, server: multi)
    --data-dir <dir>                Data directory (${DATA_DIR_HELP})
    --state-db <path>               Path to state.db (default: <data-dir>/state.db)
    --traces-dir <dir>              Path to CAS traces dir (default: <db-dir>/traces)
    --socket <path>                 Path to kernel IPC endpoint (Unix socket or Named Pipe)
    --host <host>                   Gateway bind host (local: 127.0.0.1, server: 0.0.0.0)
    --port <port>                   Gateway bind port (0 for ephemeral, default: 3140)
    --runners <n>                   Number of leaf-runner workers (local: 1, server: 3)
    --json                          Emit machine-readable JSON lifecycle events

  leaf export [--markdown [--issue <I...>]] [--include-attachments] [--data-dir <dir> | --state-db <path>] > workspace.json
                                    Export local history as JSON (default) or readable Markdown (--markdown [--issue <I...>]).
                                    Known credentials are redacted; --include-attachments (JSON only) embeds unredacted files.
  leaf import <workspace.json> [--data-dir <dir> | --state-db <path>]
                                    Restore history and files into an empty offline workspace
  leaf status [--timeout-ms <ms>] [--data-dir <dir>] [--state-db <path>] [--gateway-url <url>] [--repo <dir>] [--json]
                                    Inspect local runtime status, port, data directory, and worktrees
  leaf stop [--data-dir <dir>] [--timeout-ms <ms>] [--force] [--json]
                                    Safely stop the local Leaf Agent inline service
  leaf uninstall [--dry-run | --apply | --yes] [--data-dir <dir>] [--state-db <path>] [--repo <dir>] [--keep-data] [--force] [--json]
                                    Preview (default --dry-run) or cleanly remove local data, managed
                                    worktrees (<data-dir>/worktrees or LEAF_WORKTREE_BASE_DIR),
                                    leaf/* & refs/leaf/archive/* refs, and temp dirs.
                                    With --force, dirty managed worktrees under <data-dir>/worktrees are
                                    soft-archived (with secrets filtered) before their checkout is removed.

  leaf doctor [--json] [--data-dir <dir>] [--home <dir>] [--gateway-url <url>] [--skip-local-models] [--timeout-ms <ms>] [--bundle [--out <path>]]
                                    Deterministic environment & runtime readiness self-check
  leaf setup [options]              Primary single-host setup (writes settings.json, policy.json, provider-keys.json)
    --runtime <auto|claude|codex|agy|opencode|devin|kimi|pi|api>
    --provider <kind>               API provider kind: openai|anthropic|gemini|custom (auto-inferred)
    --api-mode <mode>               API wire mode: chat|responses|anthropic
    --model <id>                    Default model id
    --base-url <url>                Custom API base URL (OpenAI/Anthropic/Ollama/OpenRouter)
    --api-key-env <ENV_VAR>         Read API key from env var (reference-only)
    --api-key-stdin                 Read API key securely from stdin into 0600 provider-keys.json
    --workspace <dir>               Default workspace directory
    --data-dir <dir>                Data directory (${DATA_DIR_HELP})
    --force                         Allow overwriting an existing config or rebuilding corrupted JSON
    --home <dir>                    Override home directory for CLI discovery
    --gateway-url <url>             Local Gateway base URL to probe /healthz
    --skip-local-models             Skip localhost Ollama / LM Studio probes
    --timeout-ms <ms>               Override CLI, local model and Gateway probe timeouts (50–15000 ms)
    --json                          Emit machine-readable JSON output
    leaf setup scan-work [--days N] [--max-bytes N] [--max-projects N] [--roots <dir>] [--sources <list>] [--home <dir>] [--json]
                                    Explicit read-only scan of recent local CLI user prompts & active Git projects
    leaf setup import-history [--project <dir> ...] [--apply | --clear] [--source claude|codex] [--data-dir <dir>] [--gateway-url <url>] [--token <secret> | --passphrase <secret>] [--json]
                                    Preview (default), import (--apply --project <dir>), or clear (--clear) local CLI history

  leaf settings get|set|reset|autopilot|lan ...  Targeted settings.json edits (workspace, UI, LAN, autopilot)
  leaf policy get|set|diff ... [--data-dir <dir>]  Targeted policy.json edits (models, budgets, host-ops)
  leaf ctx <command> [args...] [--data-dir <dir>]  Run ctx Agent CLI subcommands
  leaf node <command> [options]     Run Execution Node subcommands (leaf node --help for details)
${NODE_USAGE}

Configuration precedence: CLI flags > canonical LEAF_* env vars > <data-dir> config files > defaults.
Primary initializer: \`leaf setup\`; targeted overrides: \`leaf settings\` / \`leaf policy\`; node binding: \`leaf node setup\`.
`;
  process.stdout.write(help);
}

export function shouldDefaultToUp(argv: string[]): boolean {
  if (!argv.length) return true;
  if (!argv[0]!.startsWith('-')) return false;
  // Use the real parser so e.g. "--data-dir status" remains a startup option.
  const { flags, positionals } = parseArgs(argv);
  return !flags.has('help') && !flags.has('version') && !SUBCOMMANDS.has(positionals[0] ?? '');
}

function normalizeLeadingSubcommandFlags(argv: string[]): string[] {
  const leading: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const tok = argv[i]!;
    if (tok === '--json' || tok.startsWith('--json=')) {
      leading.push(tok);
      i += 1;
      continue;
    }
    if (tok === '--data-dir') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-') || next.trim() === '') {
        const restIdx = argv.findIndex((t, idx) => idx > i && SUBCOMMANDS.has(t));
        if (restIdx !== -1 && !argv.slice(i + 1, restIdx).includes('--')) {
          leading.push(tok);
          i += 1;
          continue;
        }
        return argv;
      }
      leading.push(tok, next);
      i += 2;
      continue;
    }
    if (tok.startsWith('--data-dir=')) {
      leading.push(tok);
      i += 1;
      continue;
    }
    break;
  }
  const sub = argv[i];
  if (leading.length === 0 || !sub || !SUBCOMMANDS.has(sub)) {
    return argv;
  }
  const rest = argv.slice(i + 1);
  if (sub === 'ctx' || sub === 'policy') {
    return [sub, ...leading, ...rest];
  }
  const tail = [...rest];
  const end = tail.indexOf('--');
  tail.splice(end < 0 ? tail.length : end, 0, ...leading);
  return [sub, ...tail];
}

const DIRECT_DISPATCH_SUBCOMMANDS = new Set([
  '__print-env',
  'open',
  'run',
  'import',
  'export',
  'status',
  'stop',
  'uninstall',
  'doctor',
  'setup',
  'node',
  'settings',
  'policy',
  'ctx',
]);

function hasHelpFlagBeforeTerminator(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') return false;
    if (arg === '--help' || arg === '-h') return true;
  }
  return false;
}

const SINGLE_ASCII_SUBCOMMAND_RE = /^[a-z0-9][a-z0-9_-]*$/;
const TASK_ONLY_FLAGS = new Set([
  'cwd',
  'repo',
  'workspace',
  'title',
  'priority',
  'issue',
  'follow',
  'f',
  'timeout-ms',
  'gateway-url',
  'url',
  'token',
  'passphrase',
]);

function isDirectTaskInvocation(argv: readonly string[], parsed: ParsedArgs): boolean {
  if (parsed.flags.get('help')) return false;
  if (parsed.positionals.length === 0) return false;
  if (argv.includes('--')) return true;
  if (parsed.positionals.length > 1) return true;
  for (const key of parsed.flags.keys()) {
    if (TASK_ONLY_FLAGS.has(key)) return true;
  }
  return !SINGLE_ASCII_SUBCOMMAND_RE.test(parsed.positionals[0]!);
}

export async function runCli(argv: string[]): Promise<number> {
  // Keep nested verbs in position and leave everything after the option terminator literal.
  argv = normalizeLeadingSubcommandFlags(argv);

  // Fast-path top-level, `leaf up`, `leaf open`, and `leaf run` help/version before loading runtime packages.
  if (argv[0] === 'open' && hasHelpFlagBeforeTerminator(argv.slice(1))) {
    printOpenHelp();
    return 0;
  }
  if (argv[0] === 'run' && hasHelpFlagBeforeTerminator(argv.slice(1))) {
    printRunHelp();
    return 0;
  }
  if (!DIRECT_DISPATCH_SUBCOMMANDS.has(argv[0] ?? '')) {
    const parsedFast = parseArgs(argv);
    const { positionals, flags } = parsedFast;
    if (flags.get('help') && positionals[0] === 'up') {
      printUpHelp();
      return 0;
    }
    if ((flags.get('help') && !positionals.length) || positionals[0] === 'help') {
      printHelp();
      return 0;
    }
    if (flags.get('version') && positionals.length === 0) {
      process.stdout.write(`leaf v${readLeafVersion()}\n`);
      return 0;
    }
    if (positionals.length === 0 && (flags.size === 0 || (flags.size === 1 && flags.has('json')))) {
      printHelp();
      return 0;
    }
  }

  if (argv[0] === 'ctx') {
    const [{ runWithLeafCliContext }, { runCtxCli }] = await Promise.all([
      import('./ctx/args.ts'),
      import('./ctx/index.ts'),
    ]);
    try {
      return await runWithLeafCliContext(() =>
        runCtxCli(argv.slice(1), process.env, process.cwd(), { applyFetchProxy: true }),
      );
    } catch (err: unknown) {
      const { redactSecrets } = await loadPlatformHelpers();
      const msg = redactSecrets(errorMessage(err));
      process.stderr.write(`ctx error: ${msg}\n`);
      return resolveExitCode(err);
    }
  }

  const { applyGlobalFetchProxyFromEnv, runPrintEnvSubcommand } = await loadPlatformHelpers();
  await applyGlobalFetchProxyFromEnv(process.env);

  if (argv[0] === '__print-env') {
    return runPrintEnvSubcommand(argv.slice(1));
  }

  if (argv[0] === 'open') {
    const { runLeafOpenCli } = await import('./leaf-open.ts');
    return await runLeafOpenCli(argv.slice(1));
  }

  if (argv[0] === 'run') {
    const { runLeafTaskCli } = await import('./leaf-run.ts');
    return await runLeafTaskCli(argv.slice(1));
  }

  if (argv[0] === 'import') {
    const { runLeafImportCli } = await import('./local-lifecycle.ts');
    return runLeafImportCli(argv.slice(1));
  }
  if (argv[0] === 'export') {
    const { runLeafExportCli } = await import('./local-lifecycle.ts');
    return runLeafExportCli(argv.slice(1));
  }

  if (argv[0] === 'status') {
    const { runLeafStatusCli } = await import('./local-lifecycle.ts');
    return await runLeafStatusCli(argv.slice(1));
  }

  if (argv[0] === 'stop') {
    const { runLeafStopCli } = await import('./local-lifecycle.ts');
    return await runLeafStopCli(argv.slice(1));
  }

  if (argv[0] === 'uninstall') {
    const { runLeafUninstallCli } = await import('./local-lifecycle.ts');
    return await runLeafUninstallCli(argv.slice(1));
  }

  if (argv[0] === 'doctor') {
    const { runLeafDoctorCli } = await import('./doctor-setup.ts');
    return await runLeafDoctorCli(argv.slice(1));
  }

  if (argv[0] === 'setup') {
    if (argv[1] === 'scan-work') {
      const { runSetupTakeoverScanCli } = await import('./setup-takeover-scan.ts');
      return await runSetupTakeoverScanCli(argv.slice(2));
    }
    if (argv[1] === 'import-history') {
      const { runCliHistoryImport } = await import('./cli-history-import.ts');
      return await runCliHistoryImport(argv.slice(2), {
        stdout: (chunk) => process.stdout.write(chunk),
        stderr: (chunk) => process.stderr.write(chunk),
      });
    }
    const { runLeafSetupCli } = await import('./doctor-setup.ts');
    return await runLeafSetupCli(argv.slice(1));
  }

  if (argv[0] === 'node') {
    const { runLeafNodeCli } = await import('./node-cli.ts');
    return runLeafNodeCli(argv.slice(1));
  }

  if (argv[0] === 'settings') {
    const { runLeafSettingsCli } = await import('./leaf-settings.ts');
    return runLeafSettingsCli(argv.slice(1));
  }

  if (argv[0] === 'policy') {
    const { runLeafPolicyCli } = await import('./leaf-policy.ts');
    return await runLeafPolicyCli(argv.slice(1));
  }

  const parsed = parseArgs(argv);
  const { positionals, flags, rawFlagNames } = parsed;
  const asJson = flags.get('json') === true;

  if (positionals.length === 0) {
    const unknownKey = [...flags.keys()].find((k) => k !== 'json');
    if (unknownKey) {
      const display = rawFlagNames.get(unknownKey) ?? `--${unknownKey}`;
      await writeCliError(`Unknown option: ${display}. Run \`leaf --help\` for usage.`, asJson);
      return 2;
    }
    printHelp();
    return 0;
  }

  const command = positionals[0]!;

  if (command === 'up') {
    for (const key of flags.keys()) {
      if (!ALLOWED_UP_FLAGS.has(key)) {
        const display = rawFlagNames.get(key) ?? `--${key}`;
        await writeCliError(`Unknown option for "leaf up": ${display}. Run \`leaf --help\` for usage.`, asJson);
        return 2;
      }
    }
    if (positionals.length > 1) {
      await writeCliError(`Unexpected argument for "leaf up": ${positionals[1]}`, asJson);
      return 2;
    }
    let overrides: LeafUpOverrides;
    try {
      const modeRaw = getStringFlag(parsed, 'mode');
      const pmRaw = getStringFlag(parsed, 'process-model');
      let parsedMode: LeafUpOverrides['mode'];
      let parsedPm: LeafUpOverrides['processModel'];
      try {
        parsedMode = modeRaw ? parseLeafMode(modeRaw) : undefined;
      } catch (err: unknown) {
        throw new CliUsageError(errorMessage(err));
      }
      try {
        parsedPm = pmRaw ? parseLeafProcessModel(pmRaw, 'inline') : undefined;
      } catch (err: unknown) {
        throw new CliUsageError(errorMessage(err));
      }
      overrides = {
        mode: parsedMode,
        processModel: parsedPm,
        dataDir: getStringFlag(parsed, 'data-dir'),
        stateDbPath: getStringFlag(parsed, 'state-db'),
        tracesDir: getStringFlag(parsed, 'traces-dir'),
        socketPath: getStringFlag(parsed, 'socket'),
        gatewayHost: getStringFlag(parsed, 'host'),
        gatewayPort: getIntFlag(parsed, 'port', { min: 0, max: 65535 }),
        runnerCount: getIntFlag(parsed, 'runners', { min: 0 }),
        shutdownTimeoutMs: getIntFlag(parsed, 'shutdown-timeout-ms', { min: 100 }),
        startupTimeoutMs: getIntFlag(parsed, 'startup-timeout-ms', { min: 500 }),
        json: asJson,
      };
    } catch (err: unknown) {
      await writeCliError(errorMessage(err), asJson);
      return 2;
    }
    const { runLeafUpCli } = await import('./up.ts');
    const upExitCode = await runLeafUpCli(overrides);
    if (upExitCode !== 0) return upExitCode;
    return typeof process.exitCode === 'number' && process.exitCode !== 0 ? process.exitCode : 0;
  }

  if (isDirectTaskInvocation(argv, parsed)) {
    const { runLeafTaskCli } = await import('./leaf-run.ts');
    return await runLeafTaskCli(argv);
  }

  await writeCliError(
    `Unknown command: ${command}. Run \`leaf --help\` for usage (or \`leaf run "${command}"\` to submit a task).`,
    asJson,
  );
  return 2;
}

if (isMainCliModuleUrl(import.meta.url)) {
  const wantsJson = process.argv.slice(2).includes('--json');
  runCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch(async (err) => {
      await writeCliError(errorMessage(err), wantsJson, 'cli.fatal');
      process.exit(resolveExitCode(err));
    });
}

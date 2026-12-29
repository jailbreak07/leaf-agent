// `leaf node scan` CLI subcommand — <2s read-only passive local capability discovery & 0600 config writer.

import {
  cliErrorWriter,
  DATA_DIR_HELP,
  errorMessage,
  nonEmptyString,
  parseStrictCliArgs,
  parseStrictUint,
} from './cli-output.ts';
import { stripExplicitDataDirEnv } from './config.ts';
import { redactSecrets } from '../../platform/src/index.ts';
import {
  buildNodeCapabilityManifest,
  loadNodeCapabilitiesConfig,
  mergeScanIntoConfig,
  resolveNodeCapabilitiesConfigPath,
  resolvePlatformScanEnv,
  saveNodeCapabilitiesConfig,
  scanLocalNodeCapabilities,
  type NodeCapabilitiesConfig,
  type NodeScanOptions,
  type NodeScanSummary,
} from '../../node/src/index.ts';

const SCAN_HELP = `leaf node scan — Passive <2s local capability scanner (zero secrets read or stored)

Usage:
  leaf node scan [options]

Options:
  --json                Emit deterministic machine-readable JSON output
  --write               Persist reference-only 0600 config (<data-dir>/node-capabilities.json)
  --data-dir <dir>      Leaf data directory (default: ${DATA_DIR_HELP})
  --config <path>       Custom capabilities config file path (overrides --data-dir)
  --home <dir>          Override home directory root for passive scanning
  --skip-local-models   Skip localhost Ollama / LM Studio probes
  --timeout-ms <N>      Scanner probe timeout budget in milliseconds (default: 350, max local probe 400)
  -h, --help            Show this help
`;

export interface RunNodeScanCliOptions {
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  scanOverrides?: Partial<NodeScanOptions>;
}

export interface NodeScanCliJsonOutput {
  schemaVersion: 1;
  scan: NodeScanSummary;
  configPath: string;
  written: boolean;
  config: NodeCapabilitiesConfig;
  manifest: Record<string, unknown>;
}

function formatNodeScanHumanOutput(result: NodeScanCliJsonOutput): string {
  const { scan, config } = result;
  const lines: string[] = [];
  lines.push(`Leaf Node Passive Capability Scan (${scan.platform}/${scan.arch}, ${scan.durationMs}ms)`);
  lines.push(`Config: ${result.configPath}${result.written ? ' [written, mode 0600]' : ' [read-only preview]'}`);
  lines.push('');

  const foundClis = scan.codingClis.filter((c) => c.found);
  lines.push(
    `Coding CLIs: ${foundClis.length > 0 ? foundClis.map((c) => c.id).join(', ') : '(none found on PATH)'}`,
  );
  const ideOnlyClis = scan.codingClis.filter((c) => !c.found && c.ideDetected);
  for (const ide of ideOnlyClis) {
    lines.push(
      `  Companion IDE detected (standalone ${ide.binaryName} CLI missing): ${ide.id}${ide.ideInstallPath ? ` (${ide.ideInstallPath})` : ''}${ide.detectionNote ? ` — ${ide.detectionNote}` : ''}`,
    );
  }
  for (const lm of scan.localModels) {
    const status = lm.reachable
      ? `online (${lm.models.length} models${lm.models.length > 0 ? `: ${lm.models.slice(0, 5).join(', ')}` : ''})`
      : `offline${lm.error ? ` (${lm.error})` : ''}`;
    lines.push(`Local model [${lm.provider}]: ${status}`);
  }
  lines.push('');

  const cliWithCreds = scan.codingClis.filter((c) => c.hasCredentialFile);
  lines.push(
    `CLI sessions ready: ${cliWithCreds.length > 0 ? cliWithCreds.map((c) => c.id).join(', ') : '(none)'}`,
  );
  lines.push(`Desktop capabilities (readiness only, maxConcurrency=${config.maxConcurrency}):`);
  for (const cap of scan.desktopCapabilities) {
    lines.push(
      `  - ${cap.id} (${cap.label}): available=${cap.available}${cap.requiresPermission ? ' [requires OS permission]' : ''}`,
    );
  }

  if (scan.errors.length > 0) {
    lines.push('');
    lines.push(`Warnings (${scan.errors.length}):`);
    for (const err of scan.errors) {
      lines.push(`  - ${redactSecrets(err)}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export async function runNodeScanCli(
  argv: string[],
  opts: RunNodeScanCliOptions = {},
): Promise<number> {
  const stdout = opts.stdout ?? ((chunk: string) => process.stdout.write(chunk));
  const stderr = cliErrorWriter(argv, opts.stderr);

  const parsed = parseStrictCliArgs(
    argv,
    'leaf node scan',
    stderr,
    {
      json: { type: 'boolean', default: false },
      write: { type: 'boolean', default: false },
      config: { type: 'string' },
      'data-dir': { type: 'string' },
      home: { type: 'string' },
      'skip-local-models': { type: 'boolean', default: false },
      'timeout-ms': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    true,
  );
  if (!parsed) return 2;

  const v = parsed.values;
  if (v.help) {
    stdout(SCAN_HELP);
    return 0;
  }

  const homeDir = nonEmptyString(v.home) ?? opts.scanOverrides?.homeDir;
  const configArg = nonEmptyString(v.config);
  const dataDir = nonEmptyString(v['data-dir']);
  if (v['data-dir'] !== undefined && !dataDir) {
    stderr('leaf node scan: --data-dir must not be empty\n');
    return 2;
  }
  let timeoutMs: number | undefined;
  if (typeof v['timeout-ms'] === 'string') {
    const parsedTimeout = parseStrictUint(v['timeout-ms'], 1);
    if (parsedTimeout === null) {
      stderr(`leaf node scan: Invalid --timeout-ms "${v['timeout-ms']}" (expected positive integer)\n`);
      return 2;
    }
    timeoutMs = parsedTimeout;
  }

  try {
    const rawEnv = opts.scanOverrides?.env ?? process.env;
    const platform = opts.scanOverrides?.platform ?? process.platform;
    const env = dataDir ? { ...stripExplicitDataDirEnv(rawEnv, platform), LEAF_DATA_DIR: dataDir } : rawEnv;
    const configPath = resolveNodeCapabilitiesConfigPath({ configPath: configArg, homeDir, env, platform });
    const scanEnv = resolvePlatformScanEnv(env, homeDir, platform);
    const scan = await scanLocalNodeCapabilities({
      ...opts.scanOverrides,
      ...(homeDir !== undefined ? { homeDir } : {}),
      env: scanEnv,
      platform,
      skipLocalModels: Boolean(v['skip-local-models'] || opts.scanOverrides?.skipLocalModels),
      ...(timeoutMs !== undefined ? { timeoutMs, localModelTimeoutMs: Math.min(timeoutMs, 400) } : {}),
    });

    for (const model of scan.localModels) {
      if (!model.reachable && model.error && model.error !== 'skipped' && !model.error.startsWith('HTTP ')) {
        model.error = `Cannot reach ${model.baseUrl} (${model.error}). Check that the local model server is running.`;
      }
    }
    const existing = loadNodeCapabilitiesConfig({ configPath });
    const merged = mergeScanIntoConfig(existing, scan, {
      ...(opts.scanOverrides?.now ? { now: opts.scanOverrides.now } : {}),
    });
    const manifest = buildNodeCapabilityManifest(merged.config);

    let written = false;
    if (v.write) {
      saveNodeCapabilitiesConfig(merged.config, { configPath });
      written = true;
    }

    const output: NodeScanCliJsonOutput = {
      schemaVersion: 1,
      scan,
      configPath,
      written,
      config: merged.config,
      manifest,
    };

    if (v.json) {
      stdout(`${JSON.stringify(output, null, 2)}\n`);
    } else {
      stdout(formatNodeScanHumanOutput(output));
    }
    return 0;
  } catch (err: unknown) {
    stderr(`leaf node scan error: ${errorMessage(err)}\n`);
    return 1;
  }
}

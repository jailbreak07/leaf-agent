import { scanCliHistoryImport } from '../../node/src/index.ts';
import {
  normalizeGatewayConnectUrl,
  readDesktopLanPassphrase,
  redactSecrets,
  resolveDefaultLocalDataDir,
} from '../../platform/src/index.ts';
import { DATA_DIR_HELP, cliErrorWriter, errorMessage, parseStrictCliArgs } from './cli-output.ts';
import { inspectLocalRuntime } from './local-lifecycle.ts';

const IMPORT_HISTORY_HELP = `leaf setup import-history — Preview, import, or clear local Claude/Codex CLI history

Usage:
  leaf setup import-history [--project <dir> ...] [--source claude|codex] [--json]
  leaf setup import-history --apply --project <dir> [--project <dir> ...] [options]
  leaf setup import-history --clear [--project <dir>] [--source claude|codex] [options]

Options:
  --project <dir>          Target project directory (repeatable; required with --apply)
  --apply                  Import selected --project <dir> history into the running Leaf Gateway
  --clear                  Remove previously imported CLI history (optionally scoped by one --project / --source)
  --source <claude|codex>  Limit import or clear to a single CLI history source
  --data-dir <dir>         Leaf data directory (${DATA_DIR_HELP})
  --gateway-url <url>      Gateway base URL (default: running local Gateway or LEAF_GATEWAY_URL)
  --token <secret>         Bearer session/editor token (or LEAF_SESSION_TOKEN / LEAF_EDITOR_TOKEN)
  --passphrase <secret>    Owner passphrase for auth-enabled Gateways (or LEAF_AUTH_PASSPHRASE)
  --json                   Emit machine-readable JSON output
  -h, --help               Show this help

Without --apply or --clear, runs a read-only preview of local CLI history projects.
Exit codes: 0 success or help, 2 invalid arguments or Gateway error.
`;

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

async function resolveImportGatewayUrl(opts: {
  explicitGatewayUrl?: string;
  explicitDataDir?: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}): Promise<string> {
  if (opts.explicitGatewayUrl) {
    return normalizeGatewayConnectUrl(opts.explicitGatewayUrl);
  }
  if (!opts.explicitDataDir) {
    const fromEnv =
      nonEmpty(opts.env.LEAF_GATEWAY_URL) ??
      nonEmpty(opts.env.LEAF_GATEWAY_BASE_URL);
    if (fromEnv) return normalizeGatewayConnectUrl(fromEnv);
  }
  const runtime = await inspectLocalRuntime({
    dataDir: opts.dataDir,
    hasExplicitDataDir: Boolean(opts.explicitDataDir),
    env: opts.env,
    platform: opts.platform,
    timeoutMs: 1_500,
  });
  if (runtime.gatewayUrl && (runtime.pidAlive || runtime.desktopAlive || runtime.kernelReachable)) {
    return normalizeGatewayConnectUrl(runtime.gatewayUrl);
  }
  throw new Error(
    `No running Leaf Gateway found for data dir "${opts.dataDir}". Start Leaf with \`leaf up\` or pass --gateway-url <http(s)://...>.`,
  );
}

function resolveImportAuthCredential(opts: {
  token?: string;
  passphrase?: string;
  explicitDataDir?: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
}): string | undefined {
  if (opts.token) return opts.token;
  if (opts.passphrase) return opts.passphrase;
  if (!opts.explicitDataDir) {
    const fromEnv =
      nonEmpty(opts.env.LEAF_SESSION_TOKEN) ??
      nonEmpty(opts.env.LEAF_AUTH_PASSPHRASE) ??
      nonEmpty(opts.env.LEAF_EDITOR_TOKEN);
    if (fromEnv) return fromEnv;
  }
  return nonEmpty(readDesktopLanPassphrase(opts.dataDir));
}

export async function runCliHistoryImport(
  argv: string[],
  io: {
    stdout: (s: string) => void;
    stderr: (s: string) => void;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    fetchImpl?: typeof fetch;
  },
): Promise<number> {
  const env = io.env ?? process.env;
  const platform = io.platform ?? process.platform;
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;
  const stderr = cliErrorWriter(argv, io.stderr);
  const command = 'leaf setup import-history';
  const parsed = parseStrictCliArgs(argv, command, stderr, {
    json: { type: 'boolean' },
    apply: { type: 'boolean' },
    clear: { type: 'boolean' },
    source: { type: 'string' },
    project: { type: 'string', multiple: true },
    'data-dir': { type: 'string' },
    'gateway-url': { type: 'string' },
    token: { type: 'string' },
    passphrase: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  });
  if (!parsed) return 2;
  const {
    json,
    apply,
    clear,
    source,
    project,
    'data-dir': rawDataDir,
    'gateway-url': rawGatewayUrl,
    token: rawToken,
    passphrase: rawPassphrase,
    help,
  } = parsed.values;
  if (help) {
    io.stdout(IMPORT_HISTORY_HELP);
    return 0;
  }
  if (typeof rawDataDir === 'string' && !rawDataDir.trim()) {
    stderr(`${command}: --data-dir requires a non-empty directory path\n`);
    return 2;
  }
  if (typeof rawGatewayUrl === 'string' && !rawGatewayUrl.trim()) {
    stderr(`${command}: --gateway-url requires a non-empty URL\n`);
    return 2;
  }
  const projects = (project ?? []) as string[];
  if (source !== undefined && source !== 'claude' && source !== 'codex') {
    stderr(`${command}: --source must be claude or codex\n`);
    return 2;
  }
  if (projects.some(p => !p.trim()) || (clear && (apply || projects.length > 1))) {
    stderr(`${command}: use non-empty project paths and clear at most one project at a time without --apply\n`);
    return 2;
  }
  if (apply && projects.length === 0) {
    stderr(`${command}: --apply requires at least one --project <dir> (omit --apply for read-only preview)\n`);
    return 2;
  }
  if (clear || apply) {
    const explicitDataDir = nonEmpty(rawDataDir);
    const dataDir = explicitDataDir ?? resolveDefaultLocalDataDir({ env, platform });
    let gateway: string;
    try {
      gateway = await resolveImportGatewayUrl({
        explicitGatewayUrl: nonEmpty(rawGatewayUrl),
        explicitDataDir,
        dataDir,
        env,
        platform,
      });
    } catch (err: unknown) {
      stderr(`${command}: ${redactSecrets(errorMessage(err))}\n`);
      return 2;
    }
    const authCredential = resolveImportAuthCredential({
      token: nonEmpty(rawToken),
      passphrase: nonEmpty(rawPassphrase),
      explicitDataDir,
      dataDir,
      env,
    });
    const endpoint = new URL(gateway.replace(/\/+$/, '') + '/api/onboarding/cli-history');
    if (clear) {
      if (source) endpoint.searchParams.set('source', source);
      if (projects[0]) endpoint.searchParams.set('projectPath', projects[0]);
    } else {
      endpoint.pathname += '/import';
    }
    const headers: Record<string, string> = {};
    if (authCredential) {
      headers.authorization = `Bearer ${authCredential}`;
    }
    if (!clear) {
      headers['content-type'] = 'application/json';
    }
    let response: Response;
    try {
      response = await fetchImpl(
        endpoint,
        clear
          ? { method: 'DELETE', headers }
          : {
              method: 'POST',
              headers,
              body: JSON.stringify({
                projects: source ? projects.map(projectPath => ({ projectPath, source })) : projects,
              }),
            },
      );
    } catch (err: unknown) {
      stderr(`${command}: Failed to reach Leaf Gateway at ${gateway}: ${redactSecrets(errorMessage(err))}\n`);
      return 2;
    }
    if (!response.ok) {
      if (response.status === 401) {
        stderr(`${command}: Leaf Gateway at ${gateway} requires authentication (HTTP 401). Set LEAF_AUTH_PASSPHRASE or pass --passphrase / --token.\n`);
      } else {
        stderr(`${command}: Gateway returned ${response.status}\n`);
      }
      return 2;
    }
    io.stdout(`${await response.text()}\n`);
    return 0;
  }
  const preview = await scanCliHistoryImport({ env, projects: projects.length ? projects : undefined });
  if (json) {
    io.stdout(`${JSON.stringify({ ...preview, selectedProjects: projects }, null, 2)}\n`);
  } else if (preview.projects.length === 0) {
    io.stdout(
      projects.length > 0
        ? 'No importable local Claude Code or Codex CLI history found for the specified project(s).\n'
        : 'No importable local Claude Code or Codex CLI history found.\n',
    );
  } else {
    io.stdout(`${preview.projects.map(p => `${p.projectName}\t${p.projectPath}\t${p.segmentCount} segments`).join('\n')}\n`);
  }
  return 0;
}

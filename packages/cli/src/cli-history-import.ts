import { scanCliHistoryImport } from '../../node/src/index.ts';
import {
  normalizeGatewayConnectUrl,
  readDesktopLanPassphrase,
  redactSecrets,
  resolveDefaultLocalDataDir,
} from '../../platform/src/index.ts';
import { cliErrorWriter, errorMessage, parseStrictCliArgs } from './cli-output.ts';
import { inspectLocalRuntime } from './local-lifecycle.ts';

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
  } = parsed.values;
  const projects = (project ?? []) as string[];
  if (source !== undefined && source !== 'claude' && source !== 'codex') {
    stderr(`${command}: --source must be claude or codex\n`);
    return 2;
  }
  if (projects.some(p => !p.trim()) || (clear && (apply || projects.length > 1))) {
    stderr(`${command}: use non-empty project paths and clear at most one project at a time without --apply\n`);
    return 2;
  }
  if (clear || (apply && projects.length)) {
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
  io.stdout(json ? `${JSON.stringify({ ...preview, selectedProjects: projects }, null, 2)}\n`
    : preview.projects.map(p => `${p.projectName}\t${p.projectPath}\t${p.segmentCount} segments`).join('\n') + '\n');
  return 0;
}

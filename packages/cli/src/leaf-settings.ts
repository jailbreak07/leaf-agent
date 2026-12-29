import http from 'node:http';
import path from 'node:path';
import { agentSettingKeys, findSecretViolation, RuntimeSettingsStore, validAgentSetting } from '../../gateway/src/index.ts';
import { normalizeCliCatalogId } from '../../node/src/index.ts';
import { mintRootToken, verifyRootToken } from '../../kernel/src/index.ts';
import {
  assertNotProdResourceInTest,
  formatGatewayConnectUrl,
  mergeUiPrefs,
  normalizeGatewayConnectUrl,
  readInstanceRootTokenSecret,
  redactSecrets,
  resolveDefaultLocalDataDir,
  uiDefaults,
  uiSnapshot,
  type UiPref,
} from '../../platform/src/index.ts';
import { errorMessage } from './cli-output.ts';
import {
  CliUsageError,
  hasJsonFlagInArgs,
  parseStrictBoolFlagValue,
  resolveCliErrorExitCode,
} from './ctx/env.ts';
import { readDesktopFallbackRuntime } from './local-lifecycle.ts';
import { ownerAlive, readLocalInlineRuntimeState, type LocalInlineRuntimeState } from './local-runtime-state.ts';

type Values = Record<string, unknown>;
type GatewayTarget = { readonly hostname: string; readonly port: number };
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const help = `leaf settings get [key ...] | set key=value ... | reset key ... [--data-dir <dir>]
leaf settings autopilot [once|2h|8h|24h|continuous|stop] | lan [off] [--data-dir <dir>]
Edits <data-dir>/settings.json (use \`leaf setup\` for initial runtime/API setup, \`leaf policy\` for kernel/runner policy).
Use uiPrefs.theme=dark or cliMaxConcurrent.claude=3. Requires root authorization. Output is JSON.`;

function formatGatewayHttpError(statusCode: number | undefined, rawBody: string): string {
  const status = statusCode ?? 0;
  const trimmed = rawBody.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as { error?: unknown; code?: unknown; message?: unknown };
      if (parsed && typeof parsed === 'object') {
        const code = typeof parsed.code === 'string' && parsed.code.trim() ? parsed.code.trim() : '';
        const detail =
          typeof parsed.error === 'string' && parsed.error.trim()
            ? parsed.error.trim()
            : typeof parsed.message === 'string' && parsed.message.trim()
              ? parsed.message.trim()
              : '';
        if (code && detail) return `Gateway returned HTTP ${status} [${code}]: ${detail}`;
        if (detail) return `Gateway returned HTTP ${status}: ${detail}`;
        if (code) return `Gateway returned HTTP ${status} [${code}]`;
      }
    } catch {
      const snippet = trimmed.replace(/\s+/g, ' ').slice(0, 240);
      if (snippet) return `Gateway returned HTTP ${status}: ${snippet}`;
    }
  }
  return `Gateway returned HTTP ${status}`;
}

// Never follow redirects or send the capability through a global fetch proxy.
function request(target: GatewayTarget, token: string, route: string, body?: Values): Promise<Values> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: target.hostname, port: target.port, path: '/api/' + route, agent: false,
      method: body ? route === 'settings' ? 'PUT' : 'POST' : 'GET',
      headers: { 'x-leaf-root-token': token, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(15_000),
    }, res => {
      let data = '';
      res.setEncoding('utf8').on('data', chunk => { data += chunk; }).on('error', reject).on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(formatGatewayHttpError(res.statusCode, data)));
        try { resolve(JSON.parse(data)); } catch { reject(new Error('Invalid Gateway response')); }
      });
    });
    req.on('error', reject).end(body && JSON.stringify(body));
  });
}

function parseLoopbackGatewayTarget(rawUrl: string): GatewayTarget | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\\\0]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(normalizeGatewayConnectUrl(trimmed));
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' || parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') return null;
  const hostname = parsed.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) return null;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { hostname, port };
}

function runtimeStateGatewayTarget(state: LocalInlineRuntimeState | null): GatewayTarget | null {
  if (!state || !Number.isInteger(state.port) || state.port <= 0 || state.port > 65535) return null;
  if (state.gatewayUrl) {
    const fromUrl = parseLoopbackGatewayTarget(state.gatewayUrl);
    if (fromUrl) return fromUrl;
  }
  const host = state.host?.trim() || '127.0.0.1';
  return parseLoopbackGatewayTarget(formatGatewayConnectUrl(host, state.port));
}

function envGatewayTarget(env: NodeJS.ProcessEnv): GatewayTarget | null {
  const explicitUrl = env.LEAF_GATEWAY_BASE_URL?.trim() || env.LEAF_GATEWAY_URL?.trim();
  if (explicitUrl) {
    const target = parseLoopbackGatewayTarget(explicitUrl);
    if (!target) throw new Error('Invalid Gateway URL (loopback HTTP required)');
    return target;
  }
  const rawPort = env.LEAF_GATEWAY_PORT?.trim();
  if (!rawPort || rawPort === '0') return null;
  if (!/^\d+$/.test(rawPort)) throw new Error('Invalid Gateway port');
  const port = Number.parseInt(rawPort, 10);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('Invalid Gateway port');
  const rawHost = env.LEAF_GATEWAY_HOST?.trim() || '127.0.0.1';
  const target = parseLoopbackGatewayTarget(formatGatewayConnectUrl(rawHost, port));
  if (!target) throw new Error('Invalid Gateway host (loopback required)');
  return target;
}

function resolveGatewayTarget(dir: string, env: NodeJS.ProcessEnv, hasExplicitDataDir: boolean): GatewayTarget {
  const runtimeState = readLocalInlineRuntimeState(dir);
  const runtimeTarget = runtimeStateGatewayTarget(runtimeState);
  if (runtimeState && ownerAlive(runtimeState) && runtimeTarget) return runtimeTarget;

  const desktopPort = readDesktopFallbackRuntime(dir).port;
  const desktopTarget = desktopPort ? { hostname: '127.0.0.1', port: desktopPort } : null;

  if (hasExplicitDataDir) {
    return desktopTarget ?? runtimeTarget ?? envGatewayTarget(env) ?? { hostname: '127.0.0.1', port: 3140 };
  }
  return envGatewayTarget(env) ?? desktopTarget ?? runtimeTarget ?? { hostname: '127.0.0.1', port: 3140 };
}

function isBoundOrProxiedSession(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.LEAF_CTX_PROXY_SOCK?.trim() ||
    env.LEAF_BG_PROXY_SOCK?.trim() ||
    env.LEAF_ACTOR_ID?.trim() ||
    env.LEAF_TURN_ID?.trim() ||
    env.LEAF_LEASE_EPOCH?.trim() ||
    env.LEAF_SESSION_ID?.trim() ||
    env.LEAF_PARENT_ID?.trim() ||
    env.LEAF_WORKTREE_ROOT?.trim() ||
    env.LEAF_DELIVERABLES_DIR?.trim(),
  );
}

type SettingsRootAuth =
  | { readonly kind: 'token'; readonly token: string; readonly verifySecret: string | null }
  | { readonly kind: 'uninitialized'; readonly secretPath: string };

function resolveInstanceSecret(env: NodeJS.ProcessEnv, dataDir: string, hasExplicitDataDir: boolean): string | null {
  if (hasExplicitDataDir) {
    return readInstanceRootTokenSecret(dataDir) || env.LEAF_ROOT_TOKEN_SECRET?.trim() || null;
  }
  return env.LEAF_ROOT_TOKEN_SECRET?.trim() || readInstanceRootTokenSecret(dataDir);
}

function resolveSettingsRootAuth(
  env: NodeJS.ProcessEnv,
  dataDir: string,
  hasExplicitDataDir: boolean,
): SettingsRootAuth {
  const explicit = env.LEAF_ROOT_TOKEN?.trim();
  if (explicit) {
    return {
      kind: 'token',
      token: explicit,
      verifySecret: resolveInstanceSecret(env, dataDir, hasExplicitDataDir),
    };
  }
  if (env.LEAF_ROOT_TOKEN !== undefined || isBoundOrProxiedSession(env)) {
    throw new Error('403 Root settings access required');
  }
  const envSecret = env.LEAF_ROOT_TOKEN_SECRET?.trim() || null;
  if (!hasExplicitDataDir && envSecret) {
    return {
      kind: 'token',
      token: mintRootToken('root', envSecret, { actorKind: 'root', ttlMs: 60_000 }),
      verifySecret: envSecret,
    };
  }
  const disk = readInstanceRootTokenSecret(dataDir, { detailed: true });
  if (disk.status === 'ok') {
    return {
      kind: 'token',
      token: mintRootToken('root', disk.secret, { actorKind: 'root', ttlMs: 60_000 }),
      verifySecret: disk.secret,
    };
  }
  if (disk.status === 'permission_denied') {
    throw new Error(
      `Permission denied (${disk.errnoCode}) reading Leaf root secret at "${disk.filePath}". Run as the same OS user as the Leaf service or set LEAF_ROOT_TOKEN.`,
    );
  }
  if (disk.status === 'invalid') {
    throw new Error('403 Root settings access required');
  }
  if (hasExplicitDataDir && envSecret) {
    return {
      kind: 'token',
      token: mintRootToken('root', envSecret, { actorKind: 'root', ttlMs: 60_000 }),
      verifySecret: envSecret,
    };
  }
  return { kind: 'uninitialized', secretPath: disk.filePath };
}

function isConnectionRefused(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if ((err as NodeJS.ErrnoException).code === 'ECONNREFUSED') return true;
  return err instanceof AggregateError && err.errors.length > 0 && err.errors.every(isConnectionRefused);
}

function isGatewayHttpResponseError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message.startsWith('Gateway returned HTTP ') || err.message === 'Invalid Gateway response';
}

function parseSettingsArgs(argv: string[]): { help: boolean; asJson: boolean; dataDir?: string; positionals: string[] } {
  let showHelp = false;
  let asJson = false;
  let dataDir: string | undefined;
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--json') {
      asJson = true;
      continue;
    }
    if (arg.startsWith('--json=')) {
      asJson = parseStrictBoolFlagValue(arg.slice('--json='.length), 'json');
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
      continue;
    }
    if (arg === '--data-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-') || !next.trim()) throw new CliUsageError('Missing value for --data-dir');
      dataDir = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (!val) throw new CliUsageError('Missing value for --data-dir');
      dataDir = val;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new CliUsageError(`Unknown option for "leaf settings": ${arg}`);
    }
    positionals.push(arg);
  }
  return { help: showHelp, asJson, dataDir, positionals };
}

function canonicalSettingKey(key: string): string {
  return key === 'model.project' ? 'worker' : key;
}

function patchFor(args: string[], reset: boolean): Values {
  const patch: Values = Object.create(null), prefs: Values = Object.create(null);
  const limits: Values = Object.create(null);
  const hasWorker = args.some(arg => arg.startsWith('worker='));
  for (const arg of args) {
    const eq = arg.indexOf('=');
    if (reset ? eq !== -1 : eq < 1 || eq === arg.length - 1) throw new CliUsageError(help);
    const inputKey = reset ? arg : arg.slice(0, eq), raw = arg.slice(eq + 1);
    const key = canonicalSettingKey(inputKey);
    // Match the Gateway's precedence when both names are supplied.
    if (hasWorker && inputKey === 'model.project') continue;
    if (key.startsWith('uiPrefs.')) {
      const k = key.slice(8) as UiPref;
      if (!Object.hasOwn(uiDefaults, k)) throw new CliUsageError('Unknown UI preference');
      prefs[k] = reset ? uiDefaults[k] : raw === 'true' || raw === 'false' ? raw === 'true' : raw;
      patch.uiPrefs = prefs;
    } else if (key.startsWith('cliMaxConcurrent.')) {
      const id = normalizeCliCatalogId(key.slice('cliMaxConcurrent.'.length));
      if (!id) throw new CliUsageError('Unknown CLI');
      limits[id] = reset ? null : Number(raw);
      patch.cliMaxConcurrent = limits;
    } else if (reset) {
      if (key === 'uiPrefs') patch[key] = uiDefaults;
      else if (['model.root', 'worker'].includes(key)) patch[key] = '';
      else if (['maxConcurrent', 'cliMaxConcurrent', 'dailyBudgetCents', 'monthlyBudgetCents'].includes(key)) patch[key] = null;
      else throw new CliUsageError('No safe reset for this key. Specify an explicit value.');
    } else if (key === 'desktop.imports.primaryCodingCliId') {
      patch['desktop.imports'] = { primaryCodingCliId: normalizeCliCatalogId(raw) };
    } else {
      patch[key] = ['maxConcurrent', 'compactAtTokens', 'dailyBudgetCents', 'monthlyBudgetCents'].includes(key) ? Number(raw) : raw;
      if (key === 'activeProviderKind') patch.providerKind = raw;
    }
  }
  if (!args.length || !Object.entries(patch).every(([k, v]) => validAgentSetting(k, v))) {
    throw new CliUsageError('Unsupported setting or invalid value. Credentials and privileged changes require the app.');
  }
  return patch;
}

function select(values: Values, keys: string[]): Values {
  // Offline reads bypass the Gateway's folding of legacy worker keys.
  const worker = [values.worker, values['model.worker'], values['model.project']]
    .find(value => typeof value === 'string' && value.trim());
  if (worker !== undefined && worker !== values.worker) values = { ...values, worker };
  const safe: Values = { uiPrefs: { ...uiDefaults, ...uiSnapshot(values).uiPrefs } };
  for (const k of agentSettingKeys) {
    if (k === 'uiPrefs' || !Object.hasOwn(values, k) || findSecretViolation(values[k], k)) continue;
    if (k === 'desktop.imports') {
      const imports = values[k] as Values;
      safe[k] = { codingCliIds: imports?.codingCliIds, primaryCodingCliId: imports?.primaryCodingCliId };
    } else safe[k] = values[k];
  }
  if (!keys.length) return safe;
  keys = keys.flatMap(k => k === 'budget' ? ['dailyBudgetCents', 'monthlyBudgetCents'] : [canonicalSettingKey(k)]);
  return Object.fromEntries(keys.map(key => {
    if (agentSettingKeys.has(key)) return [key, safe[key] ?? null];
    const m = /^(uiPrefs|cliMaxConcurrent|desktop\.imports)\.([\w-]+)$/.exec(key);
    if (!m) throw new CliUsageError('Unknown setting');
    const group = safe[m[1]!] as Values | undefined;
    if (m[1] === 'cliMaxConcurrent') {
      const id = normalizeCliCatalogId(m[2]);
      if (!id) throw new CliUsageError('Unknown CLI');
      return [key, group?.[id] ?? null];
    }
    if (!group || !Object.hasOwn(group, m[2]!)) throw new CliUsageError('Unknown setting');
    return [key, group[m[2]!]];
  }));
}

export interface SettingsGatewayRequestInfo {
  readonly method: 'GET' | 'PUT' | 'POST';
  readonly route: string;
  readonly body?: Values;
}

export type SettingsGatewayRequestInterceptor = (
  req: SettingsGatewayRequestInfo,
  proceed: () => Promise<Values>,
) => Promise<Values>;

export interface RunLeafSettingsCliOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly onGatewayRequest?: SettingsGatewayRequestInterceptor;
}

async function executeLeafSettings(
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  stdout: (chunk: string) => void,
  onGatewayRequest?: SettingsGatewayRequestInterceptor,
): Promise<number> {
  const parsed = parseSettingsArgs(argv);
  const [op, ...args] = parsed.positionals;
  if (parsed.help || !op) {
    stdout(`${help}\n`);
    return 0;
  }
  if (!['get', 'set', 'reset', 'autopilot', 'lan'].includes(op)) {
    throw new CliUsageError(help);
  }
  if (op === 'autopilot' && args.length > 1) {
    throw new CliUsageError(help);
  }
  if (op === 'lan' && !(args.length === 0 || (args.length === 1 && args[0] === 'off'))) {
    throw new CliUsageError('Enable LAN and manage passphrases in the desktop app');
  }
  const patch = op === 'set' || op === 'reset' ? patchFor(args, op === 'reset') : undefined;

  const hasExplicitDataDir = Boolean(parsed.dataDir);
  const dir = parsed.dataDir
    ? path.resolve(cwd, parsed.dataDir)
    : env.LEAF_DATA_DIR?.trim()
      ? path.resolve(cwd, env.LEAF_DATA_DIR.trim())
      : env.LEAF_STATE_DB?.trim()
        ? path.dirname(path.resolve(cwd, env.LEAF_STATE_DB.trim()))
        : resolveDefaultLocalDataDir({ env });
  const auth = resolveSettingsRootAuth(env, dir, hasExplicitDataDir);
  const target = resolveGatewayTarget(dir, env, hasExplicitDataDir);
  const gatewayUrl = formatGatewayConnectUrl(target.hostname, target.port);
  const print = (output: unknown) => {
    stdout(`${JSON.stringify(output)}\n`);
    return 0;
  };
  const sendRequest = (reqTarget: GatewayTarget, reqToken: string, reqRoute: string, reqBody?: Values): Promise<Values> => {
    const proceed = () => request(reqTarget, reqToken, reqRoute, reqBody);
    if (!onGatewayRequest) return proceed();
    const method = reqBody ? (reqRoute === 'settings' ? 'PUT' : 'POST') : 'GET';
    return onGatewayRequest({ method, route: reqRoute, body: reqBody }, proceed);
  };

  if (op === 'autopilot' || op === 'lan') {
    if (auth.kind === 'uninitialized') {
      try {
        await sendRequest(target, '', 'settings');
      } catch (err) {
        if (isConnectionRefused(err)) {
          throw new Error(
            `Leaf is not running in "${dir}" (Gateway unreachable at ${gatewayUrl}). Start Leaf with \`leaf up\` first.`,
            { cause: err },
          );
        }
        if (!isGatewayHttpResponseError(err)) throw err;
      }
      throw new Error('403 Root settings access required');
    }
    const callOnline = async (route: string, body?: Values): Promise<Values> => {
      try {
        return await sendRequest(target, auth.token, route, body);
      } catch (err) {
        if (isConnectionRefused(err)) {
          throw new Error(
            `Leaf Gateway is unreachable at ${gatewayUrl}. Start Leaf with \`leaf up\` first.`,
            { cause: err },
          );
        }
        throw err;
      }
    };
    if (op === 'autopilot') {
      return print(await callOnline('autopilot', args.length ? { action: args[0] } : undefined));
    }
    if (!args.length) return print((await callOnline('nodes')).network);
    return print(await callOnline('nodes/lan-config', { enabled: false }));
  }

  const settingsPath = hasExplicitDataDir
    ? path.join(dir, 'settings.json')
    : env.LEAF_SETTINGS_PATH?.trim()
      ? path.resolve(cwd, env.LEAF_SETTINGS_PATH.trim())
      : path.join(dir, 'settings.json');
  let offline: RuntimeSettingsStore | undefined;
  let before: Values;
  if (auth.kind === 'uninitialized') {
    let liveGatewayResponded = false;
    try {
      await sendRequest(target, '', 'settings');
      liveGatewayResponded = true;
    } catch (err) {
      if (isGatewayHttpResponseError(err)) {
        liveGatewayResponded = true;
      } else if (!isConnectionRefused(err)) {
        throw err;
      }
    }
    if (liveGatewayResponded) {
      throw new Error('403 Root settings access required');
    }
    assertNotProdResourceInTest(settingsPath, 'data_dir', env);
    offline = new RuntimeSettingsStore(settingsPath);
    before = offline.readAllStrict();
  } else {
    try {
      before = (await sendRequest(target, auth.token, 'settings')).settings as Values;
      if (!before || typeof before !== 'object') throw new Error('Invalid settings response');
    } catch (err) {
      // Only a refused initial connection is offline. Never retry a rejected or ambiguous write.
      if (!isConnectionRefused(err)) throw err;
      const cap = verifyRootToken(auth.token, auth.verifySecret);
      if (!cap.ok || (cap.actorKind ? cap.actorKind !== 'root' : cap.actorId !== 'root')) {
        throw new Error('403 Offline root verification failed');
      }
      assertNotProdResourceInTest(settingsPath, 'data_dir', env);
      offline = new RuntimeSettingsStore(settingsPath);
      before = offline.readAllStrict();
    }
  }

  if (op === 'get') return print({ offline: !!offline, settings: select(before, args) });
  const activePatch = patch!;
  const keys = Object.keys(activePatch);
  let after: Values;
  if (offline) {
    if (keys.some(k => !['uiPrefs', 'dailyBudgetCents', 'monthlyBudgetCents', 'reasoningEffort', 'compactAtTokens', 'midTurnInjectMode'].includes(k))) {
      throw new Error('Start Leaf to synchronize runtime, concurrency, workspace or provider changes');
    }
    const store = offline;
    after = store.withWriteLock(() => {
      const latest = store.readAllStrict({ bypassCache: true });
      mergeUiPrefs(activePatch, latest);
      return store.setPatch(activePatch);
    });
  } else {
    after = (await sendRequest(target, (auth as { token: string }).token, 'settings', { settings: activePatch })).settings as Values;
  }
  if (keys.includes('cliMaxConcurrent') && !keys.includes('maxConcurrent')) keys.push('maxConcurrent');
  return print({ offline: !!offline, before: select(before, keys), after: select(after, keys) });
}

export async function runLeafSettingsCli(
  argv: string[],
  opts: RunLeafSettingsCliOptions = {},
): Promise<number> {
  const stdout = opts.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const stderr = opts.stderr ?? ((chunk: string) => { process.stderr.write(chunk); });
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  try {
    return await executeLeafSettings(argv, env, cwd, stdout, opts.onGatewayRequest);
  } catch (err: unknown) {
    const exitCode = resolveCliErrorExitCode(err);
    const clean = redactSecrets(errorMessage(err));
    if (hasJsonFlagInArgs(argv)) {
      stderr(`${JSON.stringify({ event: 'cli.error', ts: Date.now(), error: clean })}\n`);
    } else {
      stderr(`leaf: ${clean}\n`);
    }
    return exitCode;
  }
}

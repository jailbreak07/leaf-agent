import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  loadNodeSetupPolicy,
  readTokenFileStrict,
  NodeAdminAuthError,
  requestNodeAdmin,
  resolveNodeSetupPolicyPath,
  runNodeCli,
  runNodeDoctor,
  type FetchLike,
  type RuntimeCommandProbe,
  type RuntimeDriverRegistry,
} from '../../node/src/index.ts';
import { normalizeGatewayConnectUrl, resolveDefaultLocalDataDir } from '../../platform/src/index.ts';
import { cliErrorWriter, DATA_DIR_HELP, errorMessage, NODE_USAGE, parseJsonSafe } from './cli-output.ts';
import { inspectLocalRuntime } from './local-lifecycle.ts';
import { runNodeScanCli } from './node-scan.ts';
import {
  createUnifiedNodeRuntimeDriverRegistry,
  readFallbackNodePolicyFromSettings,
  rewriteNodeCliCommands,
  rewriteNodeCliPayload,
  syncLeafSettingsFromNodePolicy,
  withTempNodeSetupPolicyFile,
} from './node-setup-sync.ts';

export interface RunLeafNodeCliOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly homeDir?: string;
  readonly now?: () => number;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
  readonly setupDrivers?: RuntimeDriverRegistry;
  readonly runCommand?: RuntimeCommandProbe;
  readonly fetchImpl?: typeof fetch;
  readonly pathExists?: (filePath: string) => boolean;
  readonly localNodeState?: 'running' | 'stopped' | 'error';
}

function getEnvVarCaseAware(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'win32') return env[name];
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

function buildIsolatedEnvForDataDir(
  baseEnv: NodeJS.ProcessEnv,
  dataDir: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  const stripKeys = new Set(['LEAF_CONFIG_DIR', 'LEAF_NODE_SETUP_POLICY_PATH', 'LEAF_DATA_DIR']);
  const stripKeysLower = new Set(['leaf_config_dir', 'leaf_node_setup_policy_path', 'leaf_data_dir']);
  for (const [k, v] of Object.entries(baseEnv)) {
    if (platform === 'win32' ? stripKeysLower.has(k.toLowerCase()) : stripKeys.has(k)) continue;
    next[k] = v;
  }
  next.LEAF_DATA_DIR = dataDir;
  return next;
}

interface InspectedSetupArgs {
  readonly explicitDataDir?: string;
  readonly explicitConfigDir?: string;
  readonly hasApply: boolean;
  readonly asJson: boolean;
}

function consumeFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
): { matched: true; value: string | undefined; nextIndex: number } | { matched: false } {
  const arg = args[index]!;
  if (arg === flag) {
    const next = args[index + 1];
    if (next !== undefined && !next.startsWith('-')) {
      return { matched: true, value: next.trim() || undefined, nextIndex: index + 1 };
    }
    return { matched: true, value: undefined, nextIndex: index };
  }
  const prefix = `${flag}=`;
  if (arg.startsWith(prefix)) {
    return { matched: true, value: arg.slice(prefix.length).trim() || undefined, nextIndex: index };
  }
  return { matched: false };
}

function inspectSetupArgs(args: readonly string[]): InspectedSetupArgs {
  let explicitDataDir: string | undefined;
  let explicitConfigDir: string | undefined;
  let hasApply = false;
  let asJson = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (arg === '--json') {
      asJson = true;
      continue;
    }
    if (arg === '--apply' || arg.startsWith('--apply=')) {
      hasApply = true;
      continue;
    }
    const dataDirFlag = consumeFlagValue(args, i, '--data-dir');
    if (dataDirFlag.matched) {
      explicitDataDir = dataDirFlag.value;
      i = dataDirFlag.nextIndex;
      continue;
    }
    const configDirFlag = consumeFlagValue(args, i, '--config-dir');
    if (configDirFlag.matched) {
      explicitConfigDir = configDirFlag.value;
      i = configDirFlag.nextIndex;
    }
  }

  return { explicitDataDir, explicitConfigDir, hasApply, asJson };
}

async function nodeDoctor(args: string[], opts: RunLeafNodeCliOptions): Promise<number> {
  const baseEnv = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const writeOut = opts.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });

  const { values } = parseArgs({
    args,
    options: {
      'verify-inference': { type: 'boolean' },
      'timeout-ms': { type: 'string' },
      'config-dir': { type: 'string' },
      'data-dir': { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const raw = values['timeout-ms'];
  const timeoutMs = raw === undefined ? undefined : Number(raw);
  if (raw !== undefined && (!/^\d+$/.test(raw) || !Number.isSafeInteger(timeoutMs))) {
    throw new Error('Expected a non-negative integer for --timeout-ms');
  }
  for (const key of ['config-dir', 'data-dir'] as const) {
    if (values[key] !== undefined && values[key].trim() === '') {
      throw new Error(`--${key} must not be empty`);
    }
  }

  const explicitDataDir = values['data-dir']?.trim() || undefined;
  const explicitConfigDir = values['config-dir']?.trim() || undefined;
  const effectiveEnv =
    explicitDataDir && !explicitConfigDir
      ? buildIsolatedEnvForDataDir(baseEnv, explicitDataDir, platform)
      : baseEnv;
  const dataDir =
    explicitDataDir ||
    resolveDefaultLocalDataDir({
      env: effectiveEnv,
      platform,
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    });
  const effectiveConfigDir = explicitConfigDir ?? explicitDataDir;

  const localNodeState =
    opts.localNodeState ??
    ((await inspectLocalRuntime({
      dataDir,
      hasExplicitDataDir: Boolean(explicitDataDir),
      env: effectiveEnv,
      timeoutMs: timeoutMs ?? 500,
    })).kernelReachable
      ? 'running'
      : 'stopped');

  const storeOpts = {
    ...(effectiveConfigDir !== undefined ? { configDir: effectiveConfigDir } : {}),
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    env: effectiveEnv,
    platform,
  };
  const hasExplicitPolicyPathEnv = Boolean(
    getEnvVarCaseAware(effectiveEnv, 'LEAF_NODE_SETUP_POLICY_PATH', platform)?.trim(),
  );

  let fallbackPolicy = null;
  if (!hasExplicitPolicyPathEnv) {
    try {
      if (loadNodeSetupPolicy(storeOpts) === null) {
        const policyDir = path.dirname(resolveNodeSetupPolicyPath(storeOpts));
        fallbackPolicy = readFallbackNodePolicyFromSettings({
          dir: policyDir,
          dataDir,
          env: effectiveEnv,
          platform,
          homeDir: opts.homeDir,
          now: opts.now,
        });
      }
    } catch {
      // Let runNodeDoctor surface SetupPolicyStoreError cleanly.
      fallbackPolicy = null;
    }
  }

  const resolvedDrivers =
    opts.setupDrivers ??
    (opts.runCommand === undefined
      ? createUnifiedNodeRuntimeDriverRegistry({
          env: effectiveEnv,
          platform,
          ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
          ...(explicitDataDir !== undefined ? { explicitDataDir } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(opts.now !== undefined ? { now: opts.now } : {}),
        })
      : undefined);

  const doctorOpts = {
    localNodeState,
    dataDir,
    ...(effectiveConfigDir !== undefined ? { configDir: effectiveConfigDir } : {}),
    timeoutMs,
    verifyInference: values['verify-inference'],
    env: effectiveEnv,
    platform,
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    ...(resolvedDrivers !== undefined ? { drivers: resolvedDrivers } : {}),
    ...(opts.runCommand !== undefined ? { runCommand: opts.runCommand } : {}),
    ...(opts.fetchImpl !== undefined ? { fetchFn: opts.fetchImpl as unknown as FetchLike } : {}),
    ...(opts.pathExists !== undefined ? { pathExists: opts.pathExists } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  };

  const report = fallbackPolicy
    ? await withTempNodeSetupPolicyFile(fallbackPolicy, platform, (policyPath) =>
        runNodeDoctor({ ...doctorOpts, policyPath }),
      )
    : await runNodeDoctor(doctorOpts);

  const connection = report.cloud === 'paired'
    ? ` localKernel=${localNodeState === 'stopped' ? 'unreachable' : localNodeState} remoteConnection=unchecked`
    : '';
  const payload = rewriteNodeCliPayload(report);
  const actions = payload.checks
    .filter(check => check.status === 'required' || check.status === 'fail')
    .map(check => check.nextAction).filter(Boolean);
  const output = values.json
    ? JSON.stringify(payload)
    : `status=${report.status} exitCode=${report.exitCode} localNode=${report.localNode} cloud=${report.cloud}${connection} defaultRuntime=${report.defaultRuntime ?? 'none'} inference=${report.inference}` +
      [...new Set(actions)].map(action => `\nnextAction=${action}`).join('');
  writeOut(`${output}\n`);
  return report.exitCode;
}

function forwardNodeCliBaseOptions(
  opts: RunLeafNodeCliOptions,
  includeSetupHooks = false,
): Partial<NonNullable<Parameters<typeof runNodeCli>[1]>> {
  return {
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
    ...(opts.arch !== undefined ? { arch: opts.arch } : {}),
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    ...(includeSetupHooks && opts.setupDrivers !== undefined ? { setupDrivers: opts.setupDrivers } : {}),
    ...(includeSetupHooks && opts.runCommand !== undefined ? { runCommand: opts.runCommand } : {}),
    ...(includeSetupHooks && opts.pathExists !== undefined ? { pathExists: opts.pathExists } : {}),
  };
}

async function nodeSetup(
  argv: string[],
  opts: RunLeafNodeCliOptions,
  stderr: (chunk: string) => void,
): Promise<number> {
  const baseEnv = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const writeOut = opts.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const inspected = inspectSetupArgs(argv.slice(1));

  const injectConfigDir = inspected.explicitDataDir !== undefined && inspected.explicitConfigDir === undefined;
  const forwardedArgv = injectConfigDir
    ? ['setup', '--config-dir', inspected.explicitDataDir!, ...argv.slice(1)]
    : argv;
  const effectiveEnv = injectConfigDir
    ? buildIsolatedEnvForDataDir(baseEnv, inspected.explicitDataDir!, platform)
    : baseEnv;

  const setupDrivers =
    opts.setupDrivers ??
    (opts.runCommand === undefined
      ? createUnifiedNodeRuntimeDriverRegistry({
          env: effectiveEnv,
          platform,
          ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
          ...(inspected.explicitDataDir !== undefined ? { explicitDataDir: inspected.explicitDataDir } : {}),
          ...(opts.now !== undefined ? { now: opts.now } : {}),
        })
      : undefined);

  let capturedOut = '';
  const exitCode = await runNodeCli(forwardedArgv, {
    ...forwardNodeCliBaseOptions(opts, true),
    ...(setupDrivers !== undefined ? { setupDrivers } : {}),
    env: effectiveEnv,
    stderr,
    stdout: (chunk) => {
      capturedOut += chunk;
    },
  });

  if (capturedOut.length > 0) {
    const parsed = inspected.asJson ? parseJsonSafe(capturedOut) : undefined;
    writeOut(
      parsed !== undefined
        ? `${JSON.stringify(rewriteNodeCliPayload(parsed))}\n`
        : rewriteNodeCliCommands(capturedOut),
    );
  }

  if (inspected.hasApply && exitCode === 0) {
    const effectiveDataDir =
      inspected.explicitDataDir ||
      resolveDefaultLocalDataDir({
        env: effectiveEnv,
        platform,
        ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      });
    const effectiveConfigDir = inspected.explicitConfigDir ?? inspected.explicitDataDir;
    const storeOpts = {
      ...(effectiveConfigDir !== undefined ? { configDir: effectiveConfigDir } : {}),
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      env: effectiveEnv,
      platform,
    };
    const policyDir = path.dirname(resolveNodeSetupPolicyPath(storeOpts));
    if (path.resolve(policyDir) === path.resolve(effectiveDataDir)) {
      try {
        const savedPolicy = loadNodeSetupPolicy(storeOpts);
        if (savedPolicy) {
          syncLeafSettingsFromNodePolicy({
            targetDir: effectiveDataDir,
            policy: savedPolicy,
            env: effectiveEnv,
            platform,
          });
        }
      } catch {
        // Best-effort sync into settings.json / policy.json; node-setup-policy.json already applied cleanly.
      }
    }
  }

  return exitCode;
}

function assertNonEmptyStringOptions(values: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string' && !value.trim()) {
      throw new Error(`Empty value for --${key}`);
    }
  }
}

function resolveExplicitDirAlias(
  dataDir: string | undefined,
  configDir: string | undefined,
): string | undefined {
  const d = dataDir?.trim() || undefined;
  const c = configDir?.trim() || undefined;
  if (d && c && path.resolve(d) !== path.resolve(c)) {
    throw new Error('Cannot specify conflicting --data-dir and --config-dir');
  }
  return d ?? c;
}

function stripValueFlag(args: readonly string[], flag: string): string[] {
  const out: string[] = [];
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      out.push(...args.slice(i));
      break;
    }
    if (arg === flag) {
      i += 1;
      continue;
    }
    if (arg.startsWith(prefix)) {
      continue;
    }
    out.push(arg);
  }
  return out;
}

const PAIR_OPTIONS = {
  url: { type: 'string' },
  code: { type: 'string' },
  'code-file': { type: 'string' },
  'node-id': { type: 'string' },
  label: { type: 'string' },
  'data-dir': { type: 'string' },
  'config-dir': { type: 'string' },
  'identity-file': { type: 'string' },
  json: { type: 'boolean' },
} as const;

const PAIR_CODE_OPTIONS = {
  url: { type: 'string' },
  label: { type: 'string' },
  'ttl-ms': { type: 'string' },
  token: { type: 'string' },
  'token-file': { type: 'string' },
  passphrase: { type: 'string' },
  'data-dir': { type: 'string' },
  'config-dir': { type: 'string' },
  'timeout-ms': { type: 'string' },
  json: { type: 'boolean' },
} as const;

const CONNECT_OPTIONS = {
  'node-id': { type: 'string' },
  url: { type: 'string' },
  'identity-file': { type: 'string' },
  token: { type: 'string' },
  'token-file': { type: 'string' },
  'private-key-file': { type: 'string' },
  mode: { type: 'string' },
  placement: { type: 'string' },
  agent: { type: 'string', multiple: true },
  capability: { type: 'string', multiple: true },
  'data-dir': { type: 'string' },
  'config-dir': { type: 'string' },
  'state-db': { type: 'string' },
  'traces-dir': { type: 'string' },
  socket: { type: 'string' },
  'policy-file': { type: 'string' },
  'drain-ms': { type: 'string' },
  json: { type: 'boolean' },
} as const;

async function nodeAdmin(
  action: 'list' | 'revoke',
  args: string[],
  opts: RunLeafNodeCliOptions,
  writeOut: (text: string) => void,
): Promise<number> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: {
      url: { type: 'string' }, 'data-dir': { type: 'string' }, 'config-dir': { type: 'string' },
      token: { type: 'string' }, 'token-file': { type: 'string' },
      passphrase: { type: 'string' }, reason: { type: 'string' }, json: { type: 'boolean' },
    },
  });
  const nodeId = positionals[0]?.trim();
  if (action === 'list' && (positionals.length || values.reason !== undefined)) {
    throw new Error('list does not accept a nodeId or --reason');
  }
  if (action === 'revoke' && (positionals.length !== 1 || !nodeId || nodeId === '.' || nodeId === '..')) {
    throw new Error('Usage: leaf node revoke <nodeId> [--reason <text>]');
  }
  assertNonEmptyStringOptions(values);
  const explicitDataDir = resolveExplicitDirAlias(values['data-dir'], values['config-dir']);
  if (values.token && values['token-file']) throw new Error('Cannot specify both --token and --token-file');
  const env = opts.env ?? process.env;
  if (values.passphrase && (values.token || values['token-file'])) {
    throw new Error('Cannot combine --passphrase with --token or --token-file');
  }
  const url = values.url?.trim() || await resolveGatewayUrl(opts, explicitDataDir);
  const authToken = values['token-file'] ? readTokenFileStrict(values['token-file']) :
    values.token?.trim() || (values.passphrase ? undefined : env.LEAF_SESSION_TOKEN?.trim());
  const passphrase = values.passphrase?.trim() || env.LEAF_AUTH_PASSPHRASE?.trim();
  const { parsedBody: body } = await requestNodeAdmin({
    url,
    ...(authToken ? { authToken } : {}),
    ...(passphrase ? { passphrase } : {}),
    localDataDir: resolveNodeDataDir(opts, explicitDataDir),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  }, action === 'list' ? { action } : { action, nodeId: nodeId!, ...(values.reason ? { reason: values.reason } : {}) });
  const invalid = new Error(`Gateway returned an invalid node ${action} response`);
  if (body?.ok !== true) throw invalid;
  let output: string;
  if (action === 'list') {
    if (!Array.isArray(body.nodes)) throw invalid;
    const rows = [['NODE ID', 'STATUS', 'CONNECTED', 'CREDENTIAL', 'PLATFORM', 'VERSION', 'LABEL']];
    for (const node of body.nodes) {
      if (typeof node?.nodeId !== 'string' || typeof node.connected !== 'boolean') throw invalid;
      const ver = typeof node.appVersion === 'string' ? node.appVersion.trim() : '';
      const sha = typeof node.nodeSha === 'string' ? node.nodeSha.trim() : '';
      const version = ver && sha && !ver.endsWith(`+${sha}`) ? `${ver}+${sha}` : ver || sha || '-';
      rows.push([node.nodeId, node.status, node.connected ? 'yes' : 'no', node.credentialStatus,
        [node.os, node.arch].filter(Boolean).join('/') || '-', version, node.deviceLabel]
        .map(cell => String(cell ?? '-').replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')));
    }
    const widths = rows[0]!.map((_, i) => rows.reduce((max, row) => Math.max(max, row[i]!.length), 0));
    output = body.nodes.length ? rows.map(row => row.map((cell, i) => cell.padEnd(widths[i]!)).join('  ').trimEnd()).join('\n')
      : 'No nodes found.';
  } else {
    if (body.nodeId !== nodeId || (body.revoked !== true && body.alreadyRevoked !== true) ||
        typeof body.disconnected !== 'boolean' || typeof body.cancelledTurns !== 'number') throw invalid;
    output = `${nodeId}: credential ${body.alreadyRevoked ? 'already revoked' : 'revoked'}, disconnected=${body.disconnected}, cancelled turns=${body.cancelledTurns}`;
  }
  writeOut(`${values.json ? JSON.stringify(body) : output}\n`);
  return 0;
}

function resolveNodeDataDir(opts: RunLeafNodeCliOptions, explicitDataDir?: string): string {
  const env = opts.env ?? process.env;
  return explicitDataDir?.trim() || resolveDefaultLocalDataDir({
    env,
    platform: opts.platform ?? process.platform,
    ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
  });
}

async function resolveGatewayUrl(opts: RunLeafNodeCliOptions, explicitDataDir?: string): Promise<string> {
  const env = opts.env ?? process.env;
  const url = env.LEAF_CONTROL_PLANE_URL?.trim() || env.LEAF_GATEWAY_URL?.trim() || env.LEAF_NODE_URL?.trim();
  if (url) return normalizeGatewayConnectUrl(url);
  const dataDir = resolveNodeDataDir(opts, explicitDataDir);
  const runtime = await inspectLocalRuntime({
    dataDir, hasExplicitDataDir: Boolean(explicitDataDir), env, timeoutMs: 1_000,
  });
  if (!runtime.gatewayUrl) {
    throw new Error('no running local Leaf Gateway found; start `leaf up` or pass --url <http(s)://...>');
  }
  return runtime.gatewayUrl;
}

async function nodePair(
  argv: string[],
  opts: RunLeafNodeCliOptions,
  stderr: (chunk: string) => void,
): Promise<number> {
  const subArgs = argv.slice(1);
  const { values } = parseArgs({
    args: subArgs,
    strict: true,
    allowPositionals: false,
    options: PAIR_OPTIONS,
  });
  assertNonEmptyStringOptions(values);
  const explicitDataDir = resolveExplicitDirAlias(values['data-dir'], values['config-dir']);
  const baseEnv = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const cleanedArgs = stripValueFlag(subArgs, '--config-dir');
  const forwardedArgv = [
    'pair',
    ...(explicitDataDir && !values['data-dir'] ? ['--data-dir', explicitDataDir] : []),
    ...cleanedArgs,
  ];
  const effectiveEnv = explicitDataDir
    ? buildIsolatedEnvForDataDir(baseEnv, explicitDataDir, platform)
    : baseEnv;
  return await runNodeCli(forwardedArgv, {
    ...forwardNodeCliBaseOptions(opts),
    env: effectiveEnv,
    stderr,
    stdout: opts.stdout,
  });
}

async function nodePairCode(
  argv: string[],
  opts: RunLeafNodeCliOptions,
  stderr: (chunk: string) => void,
): Promise<number> {
  const subArgs = argv.slice(1);
  const { values } = parseArgs({
    args: subArgs,
    strict: true,
    allowPositionals: false,
    options: PAIR_CODE_OPTIONS,
  });
  assertNonEmptyStringOptions(values);
  const explicitDataDir = resolveExplicitDirAlias(values['data-dir'], values['config-dir']);
  const cleanedArgs = stripValueFlag(subArgs, '--config-dir');
  const forwardedArgv = [
    'pair-code',
    ...(values.url ? [] : ['--url', await resolveGatewayUrl(opts, explicitDataDir)]),
    ...(explicitDataDir && !values['data-dir'] ? ['--data-dir', explicitDataDir] : []),
    ...cleanedArgs,
  ];
  return await runNodeCli(forwardedArgv, {
    ...forwardNodeCliBaseOptions(opts),
    stderr,
    stdout: opts.stdout,
  });
}

async function nodeConnect(
  argv: string[],
  opts: RunLeafNodeCliOptions,
  stderr: (chunk: string) => void,
): Promise<number> {
  const subArgs = argv.slice(1);
  const { values } = parseArgs({
    args: subArgs,
    strict: true,
    allowPositionals: false,
    options: CONNECT_OPTIONS,
  });
  assertNonEmptyStringOptions(values);
  const explicitDataDir = resolveExplicitDirAlias(values['data-dir'], values['config-dir']);
  const baseEnv = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const cleanedArgs = stripValueFlag(subArgs, '--config-dir');
  const forwardedArgv = [
    'connect',
    ...(explicitDataDir && !values['data-dir'] ? ['--data-dir', explicitDataDir] : []),
    ...cleanedArgs,
  ];
  const effectiveEnv = explicitDataDir
    ? buildIsolatedEnvForDataDir(baseEnv, explicitDataDir, platform)
    : baseEnv;
  return await runNodeCli(forwardedArgv, {
    ...forwardNodeCliBaseOptions(opts, true),
    env: effectiveEnv,
    stderr,
    stdout: opts.stdout,
    connectRuntime: async (params) => {
      const { runNodeDaemon } = await import('./node-daemon.ts');
      return runNodeDaemon(params);
    },
  });
}

export async function runLeafNodeCli(argv: string[], opts: RunLeafNodeCliOptions = {}): Promise<number> {
  const stderr = cliErrorWriter(argv, opts.stderr);
  const writeOut = opts.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const sub = argv[0];
  try {
    if (sub === 'scan') {
      return await runNodeScanCli(argv.slice(1), {
        stdout: opts.stdout,
        stderr: opts.stderr,
        scanOverrides: {
          env: opts.env, platform: opts.platform, homeDir: opts.homeDir, arch: opts.arch,
          now: opts.now, fetchFn: opts.fetchImpl,
        },
      });
    }
    const help = !sub || sub === 'help' || argv.includes('--help') || argv.includes('-h');
    if (help && sub && !sub.startsWith('-') && !['help', 'info', 'pair', 'pair-code', 'list', 'revoke', 'connect', 'setup', 'doctor'].includes(sub)) {
      throw new Error(`Unknown command: ${sub}`);
    }
    if (sub === 'doctor' && !help) return await nodeDoctor(argv.slice(1), opts);
    if (sub === 'setup' && !help) return await nodeSetup(argv, opts, stderr);
    if (sub === 'pair' && !help) return await nodePair(argv, opts, stderr);
    if (sub === 'pair-code' && !help) return await nodePairCode(argv, opts, stderr);
    if (sub === 'connect' && !help) return await nodeConnect(argv, opts, stderr);
    if ((sub === 'list' || sub === 'revoke') && !help) return await nodeAdmin(sub, argv.slice(1), opts, writeOut);
    return await runNodeCli(argv, {
      ...forwardNodeCliBaseOptions(opts, true),
      stderr,
      stdout: help
        ? (text) =>
            writeOut(
              text
                .replace(/Usage:[\s\S]*?Options:/, () => `Usage:\n${NODE_USAGE}\n\nOptions:`)
                .replace('Data directory override (or LEAF_DATA_DIR)', () => `Data directory (${DATA_DIR_HELP})`)
                .replace(
                  'Explicit runtime driver id for `setup` (e.g. claude, codex, gemini, agy, ollama, lmstudio)',
                  () => 'Explicit runtime driver id for `setup` (e.g. claude, codex, agy, opencode, devin, kimi, pi, ollama, lmstudio)',
                )
                .replace(
                  'Override Node setup policy config directory (default: ~/.leaf)',
                  () => `Override Node setup policy config directory (default: --data-dir or ${DATA_DIR_HELP})`,
                ) +
                '\nConfiguration note: `leaf setup` initializes a single-host stack; `leaf node setup` binds execution-node policy (and syncs settings.json/policy.json in the same data dir); `leaf node doctor` shares runtime discovery & auth truth with `leaf doctor`.\n',
            )
        : opts.stdout,
      connectRuntime: async (params) => {
        const { runNodeDaemon } = await import('./node-daemon.ts');
        return runNodeDaemon(params);
      },
    });
  } catch (err) {
    stderr(`leaf node: ${errorMessage(err)}\n`);
    return err instanceof NodeAdminAuthError && argv[0] === 'list' ? 1 : 2;
  }
}

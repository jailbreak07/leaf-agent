// `leaf node` CLI subcommand entrypoint (Route A Milestone A1/A3).
// Zero dependency on @leaf/runner or @leaf/cli; execution runtime is injected via `opts.connectRuntime`.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { defaultDrivers } from '@leaf/platform/provider-descriptors';
import { PrivateFileError, resolveDefaultLocalDataDir, findSecretViolation, readRegularFileStrictSync, redactSecrets } from '../../platform/src/index.ts';
import { platformTag, sanitizePlatformCapabilities } from './platform-tags.ts';
import { SAFE_LEAF_NODE_ID_RE, mergeAdvertisedCapabilities } from './leaf-sig.ts';
import type { NodePlacement, NodeTransportMode, RuntimeCapability } from './protocol.ts';
import {
  createNodePairingCode,
  formatNodePairingCodeHuman,
  loadRemoteNodeIdentity,
  normalizeControlPlaneEndpoints,
  pairRemoteNode,
  resolveRemoteNodeIdentityPath,
  sanitizeUrlForError,
  type PersistedRemoteNodeIdentity,
} from './remote-pairing.ts';
import {
  runDoctorCliSubcommand,
  runSetupCliSubcommand,
} from './setup/cli-handlers.ts';
import type {
  RuntimeCommandProbe,
  RuntimeDriverRegistry,
} from './setup/index.ts';
import type { FetchLike } from './scan/types.ts';

const MAX_TOKEN_FILE_BYTES = 16_384;
const TOKEN_FORBIDDEN_CHAR_RE = /\s|[\x00-\x1f\x7f]/;
const STRING_OPTION_KEYS = [
  'node-id',
  'url',
  'code',
  'code-file',
  'label',
  'identity-file',
  'token',
  'token-file',
  'passphrase',
  'private-key-file',
  'mode',
  'placement',
  'data-dir',
  'state-db',
  'traces-dir',
  'socket',
  'policy-file',
  'drain-ms',
  'runtime',
  'model',
  'config-dir',
  'timeout-ms',
  'ttl-ms',
] as const;

export type NodeCliMode = 'local' | 'remote-cas';

const SETUP_RUNTIME_HELP_IDS = defaultDrivers
  .filter((driver) => driver.kind !== 'desktop_app')
  .map((driver) => driver.id)
  .join(', ');

const HELP = `leaf node — Leaf Execution Node (1 physical host = 1 node)

Usage:
  leaf node info [--node-id <id>] [--mode local|remote-cas] [--placement server|desktop] [--agent <type:concurrency>] [--capability <tag>] [--json]
  leaf node pair-code [--url <http(s)://...|ws(s)://...>] [--label <deviceLabel>] [--ttl-ms <ms>] [--token <secret> | --token-file <path> | --passphrase <secret>] [--json]
  leaf node pair --url <http(s)://...|ws(s)://...> (--code <code> | --code-file <path>) [options]
  leaf node connect [--url <http(s)://...|ws(s)://...>] [options]
  leaf node setup [--plan] [--apply [plan-id]] [--runtime <id>] [--model <name>] [--config-dir <dir>] [--timeout-ms <ms>] [--json]
  leaf node doctor [--verify-inference] [--timeout-ms <ms>] [--config-dir <dir>] [--json]

Options:
  --url <url>                    Control plane URL or /ws/node endpoint (or LEAF_CONTROL_PLANE_URL; optional in remote-cas when paired)
  --code <code>                  Single-use pairing code for \`leaf node pair\` (or LEAF_NODE_PAIRING_CODE)
  --code-file <path>             Read single-use pairing code from file (or LEAF_NODE_PAIRING_CODE_FILE)
  --label <deviceLabel>          Human-readable device label for \`leaf node pair\` / \`leaf node pair-code\`
  --ttl-ms <ms>                  Pairing code TTL in milliseconds for \`leaf node pair-code\`
  --identity-file <path>         Path to 0600 remote-node-identity.json (or LEAF_NODE_IDENTITY_FILE)
  --node-id <id>                 Stable node identifier (default: paired identity, LEAF_NODE_ID, or hostname)
  --token <secret>               Bearer auth token (or LEAF_NODE_TOKEN for connect / LEAF_SESSION_TOKEN for pair-code)
  --token-file <path>            Read bearer auth token from file (or LEAF_NODE_TOKEN_FILE)
  --private-key-file <path>      Read Ed25519 LeafSig private key PEM from 0600 file (or LEAF_NODE_PRIVATE_KEY_FILE)
  --mode <local|remote-cas>      Execution transport mode (default: LEAF_NODE_MODE, remote-cas when --url/--identity-file or paired identity is present on connect, otherwise local)
  --placement <server|desktop>   Node placement class (default: server for local, desktop for remote-cas)
  --agent <type:concurrency>     Explicit agent runtime capability (repeatable)
  --capability <tag>             Explicit node capability tag (repeatable, or comma-separated LEAF_NODE_CAPABILITIES)
  --data-dir <dir>               Data directory override (or LEAF_DATA_DIR)
  --state-db <path>              Path to state.db (local mode, or LEAF_STATE_DB)
  --traces-dir <dir>             Path to traces dir (local mode, or LEAF_TRACES_DIR)
  --socket <path>                Path to kernel IPC socket (local mode, or LEAF_KERNEL_SOCK)
  --policy-file <path>           Optional hot-reloadable policy.json path
  --drain-ms <ms>                Graceful drain window on SIGTERM (default: 15000)
  --plan                         Compute deterministic setup plan without writing config (for \`setup\`)
  --apply                        Apply deterministic setup plan atomically (for \`setup\`)
  --runtime <id>                 Explicit runtime driver id for \`setup\` (e.g. ${SETUP_RUNTIME_HELP_IDS})
  --model <name>                 Optional model name for \`setup\`
  --config-dir <dir>             Override Node setup policy config directory (default: LEAF_CONFIG_DIR or <data-dir>)
  --verify-inference             Opt-in inference verification during \`doctor\` (default: disabled / zero paid calls)
  --timeout-ms <ms>              Timeout in milliseconds for \`setup\` / \`doctor\` probes and verification
  --json                         Emit machine-readable JSON output
`;

function parseRuntimes(specs: string[]): RuntimeCapability[] {
  return (specs.length > 0 ? specs : ['default:2']).map((spec) => {
    const parts = spec.split(':');
    const agentType = (parts[0] ?? '').trim();
    const max = parts[1] !== undefined ? Number(parts[1]) : 2;
    if (parts.length > 2 || !agentType || !Number.isInteger(max) || max < 1) {
      throw new Error(`Invalid --agent "${spec}" (expected <agentType>:<maxConcurrency>)`);
    }
    return { agentType, maxConcurrency: max, availableConcurrency: max, health: 'healthy' as const };
  });
}

function parseCapabilities(cliCaps: readonly string[], envRaw: string | undefined): string[] | undefined {
  const rawList: string[] = [];
  if (envRaw && envRaw.trim()) {
    for (const part of envRaw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) rawList.push(trimmed);
    }
  }
  for (const raw of cliCaps) {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new Error('Invalid --capability: tag must not be empty');
    }
    rawList.push(trimmed);
  }
  if (rawList.length === 0) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const tag of rawList) {
    if (findSecretViolation(tag, 'capability')) {
      throw new Error('Invalid --capability: secret-like values are forbidden');
    }
    if (TOKEN_FORBIDDEN_CHAR_RE.test(tag) || tag.length > 64) {
      throw new Error(`Invalid --capability "${redactSecrets(tag)}" (must be 1..64 chars with no whitespace/control chars)`);
    }
    if (!seen.has(tag)) {
      seen.add(tag);
      out.push(tag);
    }
  }
  return out;
}

function parseNodeMode(raw: string | undefined, defaultMode: NodeCliMode = 'local'): NodeCliMode {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return defaultMode;
  if (norm === 'local' || norm === 'local-fs') return 'local';
  if (norm === 'remote-cas') return 'remote-cas';
  throw new Error(`Invalid --mode "${raw}" (expected local | remote-cas)`);
}

function parseNodePlacement(raw: string | undefined, mode: NodeCliMode): NodePlacement {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return mode === 'remote-cas' ? 'desktop' : 'server';
  if (norm === 'server' || norm === 'desktop') return norm;
  throw new Error(`Invalid --placement "${raw}" (expected server | desktop)`);
}

function parseOptionalNonNegInt(raw: string | undefined, flagName: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${flagName} "${raw}" (expected non-negative integer)`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${flagName} "${raw}" (expected non-negative integer)`);
  }
  return parsed;
}

function validateWsUrl(raw: string): string {
  let parsed: URL;
  try {
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
      throw new Error('missing scheme');
    }
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid --url "${sanitizeUrlForError(raw)}" (expected ws:// or wss:// URL)`);
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new Error(`Invalid --url "${sanitizeUrlForError(raw)}" (protocol must be ws: or wss:)`);
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid --url "${sanitizeUrlForError(raw)}" (missing hostname)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid --url "${sanitizeUrlForError(raw)}" (embedded credentials are forbidden)`);
  }
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error(`Invalid --url "${sanitizeUrlForError(raw)}" (query strings and fragments are forbidden)`);
  }
  return raw;
}

function readSecretFileStrict(
  filePath: string,
  flagName: string,
  forbiddenModeMask: number,
  permDescription: string,
): string {
  const resolved = path.resolve(filePath);
  let canonicalTarget: string;
  try {
    const canonicalParent = fs.realpathSync(path.dirname(resolved));
    canonicalTarget = path.join(canonicalParent, path.basename(resolved));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read ${flagName} "${filePath}": ${msg}`);
  }
  try {
    return readRegularFileStrictSync(canonicalTarget, {
      maxBytes: MAX_TOKEN_FILE_BYTES,
      forbiddenModeMask,
      forbidHardlinks: true,
    });
  } catch (err: unknown) {
    if (err instanceof PrivateFileError) {
      switch (err.code) {
        case 'SYMLINK':
          throw new Error(`Invalid ${flagName} "${filePath}": symlinks are forbidden`);
        case 'NON_REGULAR':
          throw new Error(`Invalid ${flagName} "${filePath}": must be a regular file`);
        case 'HARDLINK':
          throw new Error(`Invalid ${flagName} "${filePath}": hardlinks are forbidden (nlink=${err.nlink})`);
        case 'INSECURE_MODE':
          throw new Error(
            `Insecure ${flagName} "${filePath}": ${permDescription} forbidden (mode 0${(err.mode ?? 0).toString(8)}; use chmod 600)`,
          );
        case 'TOO_LARGE':
          throw new Error(`Invalid ${flagName} "${filePath}": exceeds maximum size (${MAX_TOKEN_FILE_BYTES} bytes)`);
        case 'CONCURRENT_SWAP':
          throw new Error(`Invalid ${flagName} "${filePath}": symlink or concurrent replacement forbidden`);
        default: {
          const msg = err.cause instanceof Error ? err.cause.message : err.message;
          throw new Error(`Failed to read ${flagName} "${filePath}": ${msg}`);
        }
      }
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read ${flagName} "${filePath}": ${msg}`);
  }
}

export function readTokenFileStrict(filePath: string, flagName = '--token-file', forbidGroupPerms = false): string {
  const raw = readSecretFileStrict(
    filePath,
    flagName,
    forbidGroupPerms ? 0o077 : 0o007,
    forbidGroupPerms ? 'group/world permissions' : 'world permissions',
  );
  const token = raw.trim();
  if (!token) {
    throw new Error(`Empty value in ${flagName} "${filePath}"`);
  }
  if (TOKEN_FORBIDDEN_CHAR_RE.test(token)) {
    throw new Error(`Invalid value in ${flagName} "${filePath}": whitespace or control characters are forbidden`);
  }
  return token;
}

function readPrivateKeyFileStrict(filePath: string): string {
  const raw = readSecretFileStrict(filePath, '--private-key-file', 0o077, 'group/world permissions');
  const pem = raw.trim();
  const header = '-----BEGIN ' + 'PRIVATE KEY-----';
  if (!pem) {
    throw new Error(`Empty private key in --private-key-file "${filePath}"`);
  }
  if (
    !pem.startsWith(header) ||
    !pem.endsWith('-----END PRIVATE KEY-----') ||
    pem.indexOf('-----BEGIN ', 10) !== -1
  ) {
    throw new Error(`Invalid --private-key-file "${filePath}": expected PKCS#8 PEM header ${header}`);
  }
  let keyObj: crypto.KeyObject;
  try {
    keyObj = crypto.createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new Error(`Invalid --private-key-file "${filePath}": failed to parse private key PEM`);
  }
  if (keyObj.type !== 'private' || keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Invalid --private-key-file "${filePath}": expected Ed25519 private key`);
  }
  return keyObj.export({ type: 'pkcs8', format: 'pem' }).toString();
}

export interface NodeCliConnectParams {
  nodeId: string;
  explicitNodeId?: boolean;
  explicitUrl?: boolean;
  url: string;
  token?: string;
  tokenFile?: string;
  privateKeyPem?: string;
  identityPath?: string;
  mode: NodeCliMode;
  transportMode: NodeTransportMode;
  placement: NodePlacement;
  runtimes: RuntimeCapability[];
  explicitAgents: boolean;
  capabilities?: string[];
  dataDir?: string;
  stateDbPath?: string;
  tracesDir?: string;
  socketPath?: string;
  policyFilePath?: string;
  drainGraceMs?: number;
  json: boolean;
}

export interface RunNodeCliOptions {
  connectRuntime?: (params: NodeCliConnectParams) => Promise<number>;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  setupDrivers?: RuntimeDriverRegistry;
  runCommand?: RuntimeCommandProbe;
  pathExists?: (filePath: string) => boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  homeDir?: string;
  now?: () => number;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

export async function runNodeCli(argv: string[], opts: RunNodeCliOptions = {}): Promise<number> {
  const env = opts.env ?? process.env;
  const writeOut = opts.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const writeErr = opts.stderr ?? ((chunk: string) => { process.stderr.write(chunk); });

  // Support `--apply=<plan-id>` alongside `--apply <plan-id>` and bare `--apply` (B3).
  let inlineApplyPlanId: string | undefined;
  const normalizedArgv: string[] = [];
  let afterDoubleDash = false;
  for (const arg of argv) {
    if (arg === '--') {
      afterDoubleDash = true;
      normalizedArgv.push(arg);
      continue;
    }
    if (!afterDoubleDash && arg.startsWith('--apply=')) {
      const val = arg.slice('--apply='.length).trim();
      if (!val) {
        writeErr('leaf node: option --apply must not be empty when given a value\n');
        return 2;
      }
      inlineApplyPlanId = val;
      normalizedArgv.push('--apply');
      continue;
    }
    normalizedArgv.push(arg);
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: normalizedArgv,
      strict: true,
      allowPositionals: true,
      options: {
        'node-id': { type: 'string' },
        url: { type: 'string' },
        code: { type: 'string' },
        'code-file': { type: 'string' },
        label: { type: 'string' },
        'identity-file': { type: 'string' },
        token: { type: 'string' },
        passphrase: { type: 'string' },
        'token-file': { type: 'string' },
        'private-key-file': { type: 'string' },
        mode: { type: 'string' },
        placement: { type: 'string' },
        agent: { type: 'string', multiple: true },
        capability: { type: 'string', multiple: true },
        'data-dir': { type: 'string' },
        'state-db': { type: 'string' },
        'traces-dir': { type: 'string' },
        socket: { type: 'string' },
        'policy-file': { type: 'string' },
        'drain-ms': { type: 'string' },
        plan: { type: 'boolean', default: false },
        apply: { type: 'boolean', default: false },
        runtime: { type: 'string' },
        model: { type: 'string' },
        'config-dir': { type: 'string' },
        'verify-inference': { type: 'boolean', default: false },
        'timeout-ms': { type: 'string' },
        'ttl-ms': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err: unknown) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    writeErr(`leaf node: ${msg}\n`);
    return 2;
  }

  const v = parsed.values;
  const sub = parsed.positionals[0];
  if (v.help || !sub || sub === 'help') {
    writeOut(HELP);
    return 0;
  }
  const allowPlanIdPositional =
    sub === 'setup' && Boolean(v.apply) && !inlineApplyPlanId && parsed.positionals.length === 2;
  if (parsed.positionals.length > 1 && !allowPlanIdPositional) {
    writeErr(`leaf node: unexpected extra positional argument for "${redactSecrets(sub)}"\n`);
    return 2;
  }

  const strOpt = (key: string): string | undefined => {
    const val = v[key];
    return typeof val === 'string' && val.trim() ? val.trim() : undefined;
  };

  for (const key of STRING_OPTION_KEYS) {
    if (v[key] !== undefined && strOpt(key) === undefined) {
      writeErr(`leaf node: option --${key} must not be empty\n`);
      return 2;
    }
  }

  const explicitNodeIdVal = strOpt('node-id') || env.LEAF_NODE_ID?.trim() || undefined;
  const explicitNodeId = Boolean(explicitNodeIdVal);
  const nodeId = explicitNodeIdVal || os.hostname();
  const explicitCliUrl = strOpt('url');
  const rawUrl = explicitCliUrl || env.LEAF_CONTROL_PLANE_URL?.trim() || env.LEAF_NODE_URL?.trim();
  const dataDirOpt = strOpt('data-dir') || env.LEAF_DATA_DIR?.trim() || undefined;
  const identityFileOpt = strOpt('identity-file') || env.LEAF_NODE_IDENTITY_FILE?.trim() || undefined;
  const agents = Array.isArray(v.agent) ? v.agent.filter((a): a is string => typeof a === 'string') : [];
  const explicitAgents = agents.length > 0;
  const cliCapabilities = Array.isArray(v.capability) ? v.capability.filter((c): c is string => typeof c === 'string') : [];

  let mode: NodeCliMode;
  let placement: NodePlacement;
  let runtimes: RuntimeCapability[];
  let capabilities: string[] | undefined;
  let drainGraceMs: number | undefined;
  let timeoutMs: number | undefined;
  let ttlMs: number | undefined;
  let preloadedPairedIdentity: PersistedRemoteNodeIdentity | null | undefined;
  try {
    const explicitMode = strOpt('mode') ?? env.LEAF_NODE_MODE;
    let defaultMode: NodeCliMode = 'local';
    if (sub === 'connect' && !explicitMode?.trim()) {
      if (explicitCliUrl || identityFileOpt) {
        defaultMode = 'remote-cas';
      } else {
        preloadedPairedIdentity = loadRemoteNodeIdentity({
          dataDir: dataDirOpt,
          ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
          ...(opts.platform ? { platform: opts.platform } : {}),
          env,
        });
        if (preloadedPairedIdentity) {
          defaultMode = 'remote-cas';
        }
      }
    }
    mode = parseNodeMode(explicitMode, defaultMode);
    placement = parseNodePlacement(strOpt('placement') ?? env.LEAF_NODE_PLACEMENT, mode);
    runtimes = parseRuntimes(agents);
    capabilities = parseCapabilities(cliCapabilities, env.LEAF_NODE_CAPABILITIES);
    drainGraceMs = parseOptionalNonNegInt(strOpt('drain-ms') ?? env.LEAF_NODE_DRAIN_MS, '--drain-ms');
    timeoutMs = parseOptionalNonNegInt(strOpt('timeout-ms'), '--timeout-ms');
    ttlMs = parseOptionalNonNegInt(strOpt('ttl-ms'), '--ttl-ms');
    if (ttlMs !== undefined && ttlMs < 1) {
      throw new Error(`Invalid --ttl-ms "${strOpt('ttl-ms')}" (expected positive integer)`);
    }
  } catch (err: unknown) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    writeErr(`leaf node: ${msg}\n`);
    return 2;
  }

  const configDirOpt = strOpt('config-dir');

  if (sub === 'setup') {
    if (allowPlanIdPositional && !parsed.positionals[1]?.trim()) {
      writeErr('leaf node: option --apply must not be empty when given a plan-id\n');
      return 2;
    }
    return await runSetupCliSubcommand({
      planFlag: Boolean(v.plan),
      applyFlag: Boolean(v.apply),
      requestedPlanId: inlineApplyPlanId ?? (allowPlanIdPositional ? parsed.positionals[1]?.trim() : undefined),
      runtimeId: strOpt('runtime'),
      model: strOpt('model'),
      configDir: configDirOpt,
      dataDir: dataDirOpt,
      timeoutMs,
      json: Boolean(v.json),
      env,
      platform: opts.platform,
      homeDir: opts.homeDir,
      drivers: opts.setupDrivers,
      runCommand: opts.runCommand,
      fetchFn: opts.fetchImpl as unknown as FetchLike | undefined,
      pathExists: opts.pathExists,
      now: opts.now,
      writeOut,
      writeErr,
    });
  }

  if (sub === 'doctor') {
    return await runDoctorCliSubcommand({
      verifyInference: Boolean(v['verify-inference']),
      timeoutMs,
      configDir: configDirOpt,
      dataDir: dataDirOpt,
      json: Boolean(v.json),
      env,
      platform: opts.platform,
      homeDir: opts.homeDir,
      drivers: opts.setupDrivers,
      runCommand: opts.runCommand,
      fetchFn: opts.fetchImpl as unknown as FetchLike | undefined,
      pathExists: opts.pathExists,
      now: opts.now,
      writeOut,
    });
  }

  const transportMode: NodeTransportMode = mode === 'remote-cas' ? 'remote-cas' : 'local-fs';

  if (sub === 'info') {
    const effectivePlatform = opts.platform ?? process.platform;
    const effectiveArch = opts.arch ?? process.arch;
    const hostTag = platformTag(effectivePlatform, effectiveArch);
    const effectiveCaps = sanitizePlatformCapabilities(
      mergeAdvertisedCapabilities(capabilities ?? [], hostTag ? [hostTag] : []),
      { platform: effectivePlatform, arch: effectiveArch },
    );
    const payload = {
      nodeId,
      os: effectivePlatform,
      arch: effectiveArch,
      mode,
      transportMode,
      placement,
      runtimes,
      ...(effectiveCaps.length > 0 ? { capabilities: effectiveCaps } : {}),
    };
    const capSuffix = effectiveCaps.length > 0 ? ` capabilities=${effectiveCaps.join(',')}` : '';
    writeOut(
      v.json
        ? `${JSON.stringify(payload)}\n`
        : `nodeId=${nodeId} os=${payload.os}/${payload.arch} mode=${mode} placement=${placement} runtimes=${runtimes.map((r) => `${r.agentType}:${r.availableConcurrency}/${r.maxConcurrency}(${r.health})`).join(',')}${capSuffix}\n`,
    );
    return 0;
  }

  if (sub === 'pair-code') {
    const pairCodeUrl =
      explicitCliUrl ||
      env.LEAF_CONTROL_PLANE_URL?.trim() ||
      env.LEAF_GATEWAY_URL?.trim() ||
      env.LEAF_NODE_URL?.trim();
    if (!pairCodeUrl) {
      writeErr(
        'leaf node pair-code requires --url <http(s)://...|ws(s)://...> (or LEAF_CONTROL_PLANE_URL / LEAF_GATEWAY_URL)\n',
      );
      return 2;
    }
    const cliToken = strOpt('token');
    const cliTokenFile = strOpt('token-file');
    let authToken: string | undefined;
    let passphrase: string | undefined;
    try {
      if (strOpt('passphrase') && (cliToken || cliTokenFile)) {
        throw new Error('Cannot combine --passphrase with --token or --token-file');
      }
      if (cliToken && cliTokenFile) {
        throw new Error('Cannot specify both "--token" and "--token-file"');
      }
      if (cliToken) {
        authToken = cliToken;
      } else if (cliTokenFile) {
        authToken = readTokenFileStrict(cliTokenFile);
      } else if (strOpt('passphrase')) {
        passphrase = strOpt('passphrase');
      } else if (env.LEAF_SESSION_TOKEN?.trim()) {
        authToken = env.LEAF_SESSION_TOKEN.trim();
      } else if (env.LEAF_AUTH_PASSPHRASE?.trim()) {
        passphrase = env.LEAF_AUTH_PASSPHRASE.trim();
      }
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      writeErr(`leaf node pair-code: ${msg}\n`);
      return 2;
    }

    try {
      const result = await createNodePairingCode({
        url: pairCodeUrl,
        localDataDir: dataDirOpt || resolveDefaultLocalDataDir({
          env, platform: opts.platform ?? process.platform,
          ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
        }),
        ...(strOpt('label') ? { deviceLabel: strOpt('label') } : {}),
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        ...(authToken ? { authToken } : {}),
        ...(passphrase ? { passphrase } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      writeOut(
        v.json
          ? `${JSON.stringify({ ok: true, ...result })}\n`
          : formatNodePairingCodeHuman(result),
      );
      return 0;
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      writeErr(`leaf node pair-code: ${msg}\n`);
      return 1;
    }
  }

  if (sub === 'pair') {
    if (!rawUrl) {
      writeErr('leaf node pair requires --url <http(s)://...|ws(s)://...>\n');
      return 2;
    }
    const cliCode = strOpt('code');
    const cliCodeFile = strOpt('code-file');
    if (cliCode && cliCodeFile) {
      writeErr('leaf node pair: cannot specify both --code and --code-file\n');
      return 2;
    }
    let pairingCode = '';
    try {
      if (cliCode) {
        if (TOKEN_FORBIDDEN_CHAR_RE.test(cliCode)) {
          throw new Error('Invalid --code: whitespace or control characters are forbidden');
        }
        pairingCode = cliCode;
      } else if (cliCodeFile) {
        pairingCode = readTokenFileStrict(cliCodeFile, '--code-file', true);
      } else if (env.LEAF_NODE_PAIRING_CODE?.trim()) {
        const envCode = env.LEAF_NODE_PAIRING_CODE.trim();
        if (TOKEN_FORBIDDEN_CHAR_RE.test(envCode)) {
          throw new Error('Invalid LEAF_NODE_PAIRING_CODE: whitespace or control characters are forbidden');
        }
        pairingCode = envCode;
      } else if (env.LEAF_NODE_PAIRING_CODE_FILE?.trim()) {
        pairingCode = readTokenFileStrict(env.LEAF_NODE_PAIRING_CODE_FILE.trim(), '--code-file', true);
      } else {
        writeErr('leaf node pair requires --code <code> or --code-file <path>\n');
        return 2;
      }
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const scrubbed = pairingCode ? rawMsg.split(pairingCode).join('[REDACTED_CODE]') : rawMsg;
      writeErr(`leaf node pair: ${redactSecrets(scrubbed)}\n`);
      return 2;
    }

    try {
      const result = await pairRemoteNode({
        url: rawUrl,
        code: pairingCode,
        ...(explicitNodeId ? { nodeId, explicitNodeId: true } : {}),
        ...(strOpt('label') ? { deviceLabel: strOpt('label') } : {}),
        ...(dataDirOpt ? { dataDir: dataDirOpt } : {}),
        ...(identityFileOpt ? { identityPath: identityFileOpt } : {}),
        ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
        ...(opts.platform ? { platform: opts.platform, os: opts.platform } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
        env,
      });
      const out = {
        ok: true,
        nodeId: result.identity.nodeId,
        credentialId: result.identity.credentialId,
        keyAlg: result.identity.keyAlg,
        baseUrl: result.identity.baseUrl,
        wsUrl: result.identity.wsUrl,
        pairedAt: result.identity.pairedAt,
        identityPath: result.identityPath,
        ...(result.identity.deviceLabel ? { deviceLabel: result.identity.deviceLabel } : {}),
      };
      writeOut(
        v.json
          ? `${JSON.stringify(out)}\n`
          : `Paired nodeId=${out.nodeId} credentialId=${out.credentialId} wsUrl=${out.wsUrl} identity=${out.identityPath}\n`,
      );
      return 0;
    } catch (err: unknown) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const scrubbed = pairingCode ? rawMsg.split(pairingCode).join('[REDACTED_CODE]') : rawMsg;
      writeErr(`leaf node pair: ${redactSecrets(scrubbed)}\n`);
      return 1;
    }
  }

  if (sub === 'connect') {
    let url = '';
    let effectiveNodeId = nodeId;
    let token: string | undefined;
    let privateKeyPem: string | undefined;
    let pairedIdentityPath: string | undefined;
    const cliToken = strOpt('token');
    const cliTokenFile = strOpt('token-file');
    const tokenFile = cliTokenFile || env.LEAF_NODE_TOKEN_FILE?.trim() || undefined;
    const privateKeyFile = strOpt('private-key-file') || env.LEAF_NODE_PRIVATE_KEY_FILE?.trim() || undefined;
    try {
      const envToken = env.LEAF_NODE_TOKEN?.trim() || undefined;
      if (cliToken && cliTokenFile) {
        throw new Error('Cannot specify both "--token" and "--token-file"');
      }
      if (privateKeyFile && (cliToken || tokenFile || envToken)) {
        throw new Error('Cannot specify both --token/--token-file and --private-key-file');
      }
      if (identityFileOpt && mode !== 'remote-cas') {
        throw new Error('--identity-file is only supported with --mode remote-cas');
      }
      if (identityFileOpt && (privateKeyFile || cliToken || tokenFile || envToken)) {
        throw new Error('Cannot specify --identity-file together with --token/--token-file or --private-key-file');
      }

      const hasExplicitAuth = Boolean(privateKeyFile || cliToken || tokenFile || envToken);
      const cliUrl = strOpt('url');
      const envCpUrl = env.LEAF_CONTROL_PLANE_URL?.trim() || undefined;
      const envNodeUrl = env.LEAF_NODE_URL?.trim() || undefined;
      let explicitWsUrl: string | undefined;
      if (cliUrl) {
        explicitWsUrl = mode === 'remote-cas' ? normalizeControlPlaneEndpoints(cliUrl).wsUrl : validateWsUrl(cliUrl);
      } else if (envCpUrl) {
        explicitWsUrl = normalizeControlPlaneEndpoints(envCpUrl).wsUrl;
      } else if (envNodeUrl) {
        explicitWsUrl = mode === 'remote-cas' ? normalizeControlPlaneEndpoints(envNodeUrl).wsUrl : validateWsUrl(envNodeUrl);
      }

      if (mode === 'remote-cas' && (Boolean(identityFileOpt) || !explicitWsUrl || !hasExplicitAuth)) {
        const identityOptions = {
          dataDir: dataDirOpt, identityPath: identityFileOpt, homeDir: opts.homeDir, platform: opts.platform, env,
        };
        const paired = preloadedPairedIdentity !== undefined
          ? preloadedPairedIdentity
          : loadRemoteNodeIdentity(identityOptions);
        if (identityFileOpt && !paired) {
          throw new Error(`Paired remote node identity file not found: "${identityFileOpt}"`);
        }
        if (paired) {
          if (!hasExplicitAuth) {
            if (explicitWsUrl && explicitWsUrl !== paired.wsUrl) {
              throw new Error(
                `Paired identity wsUrl "${paired.wsUrl}" does not match requested url "${explicitWsUrl}"`,
              );
            }
            if (explicitNodeId && nodeId !== paired.nodeId) {
              throw new Error(
                `Node ID mismatch: --node-id "${nodeId}" does not match paired identity nodeId "${paired.nodeId}"`,
              );
            }
            effectiveNodeId = paired.nodeId;
            privateKeyPem = paired.privateKeyPem;
            pairedIdentityPath = resolveRemoteNodeIdentityPath(identityOptions);
          }
          if (!explicitWsUrl) {
            url = paired.wsUrl;
          }
        }
      }

      if (explicitWsUrl) {
        url = explicitWsUrl;
      }
      if (!url) {
        writeErr('leaf node connect requires --url <ws://...|wss://...>\n');
        return 2;
      }

      if (privateKeyFile) {
        if (!SAFE_LEAF_NODE_ID_RE.test(effectiveNodeId)) {
          throw new Error(
            `Invalid --node-id "${effectiveNodeId}" for LeafSig authentication (expected 1..64 chars matching /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)`,
          );
        }
        privateKeyPem = readPrivateKeyFileStrict(privateKeyFile);
      } else if (!privateKeyPem) {
        if (cliToken) {
          token = cliToken;
        } else if (tokenFile) {
          token = readTokenFileStrict(tokenFile);
        } else {
          token = envToken;
        }
      }
    } catch (err: unknown) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      writeErr(`leaf node: ${msg}\n`);
      return 2;
    }

    if (opts.connectRuntime) {
      const effectivePlatform = opts.platform ?? process.platform;
      const effectiveArch = opts.arch ?? process.arch;
      const sanitizedCapabilities =
        capabilities !== undefined
          ? sanitizePlatformCapabilities(capabilities, {
              platform: effectivePlatform,
              arch: effectiveArch,
            })
          : undefined;
      return await opts.connectRuntime({
        nodeId: effectiveNodeId,
        ...(explicitNodeId ? { explicitNodeId: true } : {}),
        url,
        ...(token !== undefined ? { token } : {}),
        ...(tokenFile !== undefined ? { tokenFile } : {}),
        ...(privateKeyPem !== undefined ? { privateKeyPem } : {}),
        ...(pairedIdentityPath ? { identityPath: pairedIdentityPath, explicitUrl: Boolean(rawUrl) } : {}),
        mode,
        transportMode,
        placement,
        runtimes,
        explicitAgents,
        ...(sanitizedCapabilities !== undefined && sanitizedCapabilities.length > 0
          ? { capabilities: sanitizedCapabilities }
          : {}),
        ...(dataDirOpt ? { dataDir: dataDirOpt } : {}),
        ...(strOpt('state-db') ? { stateDbPath: strOpt('state-db') } : {}),
        ...(strOpt('traces-dir') ? { tracesDir: strOpt('traces-dir') } : {}),
        ...(strOpt('socket') ? { socketPath: strOpt('socket') } : {}),
        ...(strOpt('policy-file') ? { policyFilePath: strOpt('policy-file') } : {}),
        ...(drainGraceMs !== undefined ? { drainGraceMs } : {}),
        json: Boolean(v.json),
      });
    }
    writeErr('leaf node connect requires an execution runtime handler (not wired in Milestone A1; use LeafNodeClient with onTurn).\n');
    return 2;
  }

  writeErr(`Unknown leaf node subcommand: ${redactSecrets(sub)}\n`);
  return 2;
}

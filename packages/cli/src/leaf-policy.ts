import path from 'node:path';
import { mintRootToken } from '../../kernel/src/index.ts';
import {
  readInstanceRootTokenSecret,
  redactSecrets,
  type PolicyDiffResult,
  type PolicyFieldDiff,
  type PolicySnapshot,
} from '../../platform/src/index.ts';
import { cliErrorWriter, errorMessage } from './cli-output.ts';
import {
  CliUsageError,
  extractGlobalCtxFlags,
  hasJsonFlagInArgs,
  loadCtxEnv,
  parseStrictBoolFlagValue,
  resolveCliErrorExitCode,
  withKernelClient,
  type CtxEnv,
} from './ctx/env.ts';
import { HOST_OPS_HELP_HINT } from './ctx/oss-boundary.ts';

const POLICY_HELP = `Usage:
  leaf policy get [--data-dir <dir>] [--json]
  leaf policy set <dot.path> <jsonValue> [--expected-revision N] [--data-dir <dir>] [--json]
  leaf policy set <dot.path> --unset [--expected-revision N] [--data-dir <dir>] [--json]
  leaf policy diff <dot.path> <jsonValue> [--data-dir <dir>] [--json]
  leaf policy diff <dot.path> --unset [--data-dir <dir>] [--json]
  Edits <data-dir>/policy.json (precedence: CLI flags > LEAF_* env > policy.json/settings.json > defaults).
  (${HOST_OPS_HELP_HINT})
`;

export interface RunLeafPolicyCliOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly stdout?: (chunk: string) => void;
  readonly stderr?: (chunk: string) => void;
}

interface ParsedPolicyArgs {
  help: boolean;
  asJson: boolean;
  unset: boolean;
  expectedRevision?: number;
  positionals: string[];
}

function parsePolicySubcommandArgs(argv: string[], defaultJson = false): ParsedPolicyArgs {
  let help = false;
  let asJson = defaultJson;
  let unset = false;
  let expectedRevision: number | undefined;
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
    if (arg.startsWith('--json=')) {
      asJson = parseStrictBoolFlagValue(arg.slice('--json='.length), 'json');
      continue;
    }
    if (arg === '--unset') {
      unset = true;
      continue;
    }
    if (arg === '--expected-revision') {
      const raw = argv[i + 1];
      if (raw === undefined) {
        throw new CliUsageError('Missing value for --expected-revision');
      }
      expectedRevision = parseExpectedRevision(raw);
      i += 1;
      continue;
    }
    if (arg.startsWith('--expected-revision=')) {
      expectedRevision = parseExpectedRevision(arg.slice('--expected-revision='.length));
      continue;
    }
    if (arg.startsWith('--')) {
      throw new CliUsageError(`Unknown flag for leaf policy: ${arg}`);
    }
    positionals.push(arg);
  }

  return { help, asJson, unset, expectedRevision, positionals };
}

function parseExpectedRevision(raw: string): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliUsageError(`Invalid --expected-revision value: ${JSON.stringify(raw)} (expected non-negative integer)`);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new CliUsageError(`Invalid --expected-revision value: ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function parseJsonOrStringValue(dotPath: string, raw: string): unknown {
  const clean = raw.replace(/^\uFEFF/, '');
  const trimmed = clean.trim();
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new CliUsageError(`Invalid JSON value for "${dotPath}": ${msg}`);
    }
    return clean;
  }
}

function formatDiffLines(changes: readonly PolicyFieldDiff[]): string[] {
  if (changes.length === 0) return ['  (no changes)'];
  return changes.map((c) => {
    const before = c.before === undefined ? '<unset>' : JSON.stringify(c.before);
    const after = c.after === undefined ? '<unset>' : JSON.stringify(c.after);
    return `  ~ ${c.path}: ${before} -> ${after}`;
  });
}

function resolvePolicyInstanceDataDir(ctxEnv: CtxEnv): string | null {
  if (ctxEnv.explicitDataDir && ctxEnv.dataDir?.trim()) {
    return path.resolve(ctxEnv.dataDir.trim());
  }
  const env = ctxEnv.rawEnv;
  if (env.LEAF_DATA_DIR?.trim()) return path.resolve(ctxEnv.cwd, env.LEAF_DATA_DIR.trim());
  if (env.LEAF_STATE_DB?.trim()) return path.dirname(path.resolve(ctxEnv.cwd, env.LEAF_STATE_DB.trim()));
  if (ctxEnv.dataDir?.trim()) return path.resolve(ctxEnv.dataDir.trim());
  return ctxEnv.stateDbPath ? path.dirname(ctxEnv.stateDbPath) : null;
}

function rootAuthPayload(ctxEnv: CtxEnv): { actorId: string; rootToken?: string } {
  let rootToken: string | undefined;
  if (ctxEnv.explicitDataDir && !ctxEnv.hasCtxProxy) {
    const dataDir = resolvePolicyInstanceDataDir(ctxEnv);
    const diskSecret = dataDir ? readInstanceRootTokenSecret(dataDir) : null;
    if (diskSecret) {
      rootToken = mintRootToken(ctxEnv.actorId, diskSecret, { ttlMs: 60_000 });
    }
  }
  if (!rootToken) {
    rootToken = ctxEnv.rawEnv.LEAF_ROOT_TOKEN?.trim() || undefined;
  }
  if (!rootToken) {
    let secret = ctxEnv.rawEnv.LEAF_ROOT_TOKEN_SECRET?.trim() || null;
    if (!secret && !ctxEnv.hasCtxProxy) {
      const dataDir = resolvePolicyInstanceDataDir(ctxEnv);
      if (dataDir) {
        secret = readInstanceRootTokenSecret(dataDir);
      }
    }
    if (secret) {
      rootToken = mintRootToken(ctxEnv.actorId, secret, { ttlMs: 60_000 });
    }
  }
  return {
    actorId: ctxEnv.actorId,
    ...(rootToken !== undefined ? { rootToken } : {}),
  };
}

function emitOutput(
  stdout: (chunk: string) => void,
  data: unknown,
  asJson: boolean,
  humanText: string,
): void {
  stdout(`${asJson ? JSON.stringify(data, null, 2) : humanText}\n`);
}

async function executeLeafPolicy(
  argv: string[],
  ctxEnv: CtxEnv,
  defaultJson: boolean,
  stdout: (chunk: string) => void,
): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    stdout(POLICY_HELP);
    return 0;
  }

  const parsed = parsePolicySubcommandArgs(rest, defaultJson);
  if (parsed.help) {
    stdout(POLICY_HELP);
    return 0;
  }

  if (sub === 'get') {
    if (parsed.expectedRevision !== undefined) {
      throw new CliUsageError('leaf policy get does not accept --expected-revision');
    }
    if (parsed.unset) {
      throw new CliUsageError('leaf policy get does not accept --unset');
    }
    if (parsed.positionals.length > 0) {
      throw new CliUsageError(`Unexpected extra arguments for leaf policy get: ${parsed.positionals.join(' ')}`);
    }
    const snap = await withKernelClient(ctxEnv, (client) =>
      client.request<PolicySnapshot>({
        op: 'policy.get',
        ...rootAuthPayload(ctxEnv),
      }),
    );
    const header = `policy rev=${snap.revision} exists=${snap.exists ? 'yes' : 'no'} path=${snap.path}`;
    const formatted = `${header}\n${JSON.stringify(snap.policy, null, 2)}`;
    emitOutput(stdout, snap, parsed.asJson, formatted);
    return 0;
  }

  if (sub === 'diff' || sub === 'set') {
    if (sub === 'diff' && parsed.expectedRevision !== undefined) {
      throw new CliUsageError('leaf policy diff does not accept --expected-revision');
    }
    const dotPath = parsed.positionals[0]?.trim();
    if (!dotPath) {
      throw new CliUsageError(
        `Usage: leaf policy ${sub} <dot.path> <jsonValue>${sub === 'set' ? ' [--expected-revision N]' : ''} [--unset] [--json]`,
      );
    }
    const rawValue = parsed.positionals[1];
    if (!parsed.unset && rawValue === undefined) {
      throw new CliUsageError(`leaf policy ${sub} requires <jsonValue> or --unset`);
    }
    if (parsed.unset && rawValue !== undefined) {
      throw new CliUsageError(`leaf policy ${sub} cannot combine <jsonValue> with --unset`);
    }
    const maxPos = parsed.unset ? 1 : 2;
    if (parsed.positionals.length > maxPos) {
      throw new CliUsageError(`Unexpected extra arguments for leaf policy ${sub}: ${parsed.positionals.slice(maxPos).join(' ')}`);
    }

    const value = parsed.unset ? undefined : parseJsonOrStringValue(dotPath, rawValue!);

    if (sub === 'diff') {
      const diffRes = await withKernelClient(ctxEnv, (client) =>
        client.request<PolicyDiffResult>({
          op: 'policy.diff',
          ...rootAuthPayload(ctxEnv),
          path: dotPath,
          ...(parsed.unset ? { unset: true } : { value }),
        }),
      );
      const formatted = [
        `policy diff (current rev=${diffRes.revision}, ${diffRes.changes.length} change(s)):`,
        ...formatDiffLines(diffRes.changes),
      ].join('\n');
      emitOutput(stdout, diffRes, parsed.asJson, formatted);
      return 0;
    }

    const setRes = await withKernelClient(ctxEnv, (client) =>
      client.request<PolicySnapshot & { changes: PolicyFieldDiff[] }>({
        op: 'policy.set',
        ...rootAuthPayload(ctxEnv),
        path: dotPath,
        ...(parsed.unset ? { unset: true } : { value }),
        ...(parsed.expectedRevision !== undefined
          ? { expectedRevision: parsed.expectedRevision }
          : {}),
      }),
    );
    const formatted = [
      `policy updated to rev=${setRes.revision} (${setRes.changes.length} change(s)):`,
      ...formatDiffLines(setRes.changes),
    ].join('\n');
    emitOutput(stdout, setRes, parsed.asJson, formatted);
    return 0;
  }

  throw new CliUsageError(`Unknown policy subcommand: ${sub}. Run \`leaf policy --help\` for usage.`);
}

export async function runLeafPolicyCli(
  argv: string[],
  opts: RunLeafPolicyCliOptions = {},
): Promise<number> {
  const stdout = opts.stdout ?? ((chunk: string) => { process.stdout.write(chunk); });
  const stderr = opts.stderr ?? ((chunk: string) => { process.stderr.write(chunk); });
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();

  let globalJson = false;
  let effectiveArgv: readonly string[] = argv;
  try {
    const globalFlags = extractGlobalCtxFlags(argv);
    globalJson = globalFlags.json;
    effectiveArgv = globalFlags.argv;
    const ctxEnv: CtxEnv = {
      ...loadCtxEnv(env, cwd, {
        ...(globalFlags.dataDir !== undefined ? { dataDir: globalFlags.dataDir } : {}),
        invokedViaLeaf: true,
      }),
      json: globalFlags.json,
    };
    return await executeLeafPolicy(globalFlags.argv, ctxEnv, globalFlags.json, stdout);
  } catch (err: unknown) {
    const exitCode = resolveCliErrorExitCode(err);
    const msg = errorMessage(err);
    const asJson = hasJsonFlagInArgs(effectiveArgv, globalJson);
    if (asJson) {
      cliErrorWriter(['--json'], stderr)(msg);
    } else {
      stderr(`leaf policy: ${redactSecrets(msg)}\n`);
    }
    return exitCode;
  }
}

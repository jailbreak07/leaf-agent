import { redactSecrets, resolveDefaultLocalDataDir } from '../../../platform/src/index.ts';
import {
  createNodePairingCode,
  formatNodePairingCodeHuman,
  pairRemoteNode,
} from '../remote-pairing.ts';
import { TOKEN_FORBIDDEN_CHAR_RE, type RunNodeCliOptions } from './contracts.ts';
import { readTokenFileStrict } from './secret-files.ts';

export interface PairCodeSubcommandInput {
  explicitCliUrl: string | undefined;
  cliToken: string | undefined;
  cliTokenFile: string | undefined;
  cliPassphrase: string | undefined;
  label: string | undefined;
  dataDirOpt: string | undefined;
  ttlMs: number | undefined;
  timeoutMs: number | undefined;
  json: boolean;
  env: NodeJS.ProcessEnv;
  opts: RunNodeCliOptions;
  writeOut: (chunk: string) => void;
  writeErr: (chunk: string) => void;
}

export async function runPairCodeSubcommand(input: PairCodeSubcommandInput): Promise<number> {
  const {
    explicitCliUrl,
    cliToken,
    cliTokenFile,
    cliPassphrase,
    label,
    dataDirOpt,
    ttlMs,
    timeoutMs,
    json,
    env,
    opts,
    writeOut,
    writeErr,
  } = input;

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

  let authToken: string | undefined;
  let passphrase: string | undefined;
  try {
    if (cliPassphrase && (cliToken || cliTokenFile)) {
      throw new Error('Cannot combine --passphrase with --token or --token-file');
    }
    if (cliToken && cliTokenFile) {
      throw new Error('Cannot specify both "--token" and "--token-file"');
    }
    if (cliToken) {
      authToken = cliToken;
    } else if (cliTokenFile) {
      authToken = readTokenFileStrict(cliTokenFile);
    } else if (cliPassphrase) {
      passphrase = cliPassphrase;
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
      localDataDir:
        dataDirOpt ||
        resolveDefaultLocalDataDir({
          env,
          platform: opts.platform ?? process.platform,
          ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
        }),
      ...(label ? { deviceLabel: label } : {}),
      ...(ttlMs !== undefined ? { ttlMs } : {}),
      ...(authToken ? { authToken } : {}),
      ...(passphrase ? { passphrase } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    });
    writeOut(
      json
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

export interface PairSubcommandInput {
  rawUrl: string | undefined;
  cliCode: string | undefined;
  cliCodeFile: string | undefined;
  nodeId: string;
  explicitNodeId: boolean;
  label: string | undefined;
  dataDirOpt: string | undefined;
  identityFileOpt: string | undefined;
  json: boolean;
  env: NodeJS.ProcessEnv;
  opts: RunNodeCliOptions;
  writeOut: (chunk: string) => void;
  writeErr: (chunk: string) => void;
}

export async function runPairSubcommand(input: PairSubcommandInput): Promise<number> {
  const {
    rawUrl,
    cliCode,
    cliCodeFile,
    nodeId,
    explicitNodeId,
    label,
    dataDirOpt,
    identityFileOpt,
    json,
    env,
    opts,
    writeOut,
    writeErr,
  } = input;

  if (!rawUrl) {
    writeErr('leaf node pair requires --url <http(s)://...|ws(s)://...>\n');
    return 2;
  }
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
      ...(label ? { deviceLabel: label } : {}),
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
      json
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

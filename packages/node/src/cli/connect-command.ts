import { redactSecrets } from '../../../platform/src/index.ts';
import { SAFE_LEAF_NODE_ID_RE } from '../leaf-sig.ts';
import { sanitizePlatformCapabilities } from '../platform-tags.ts';
import type { NodePlacement, NodeTransportMode, RuntimeCapability } from '../protocol.ts';
import {
  loadRemoteNodeIdentity,
  normalizeControlPlaneEndpoints,
  resolveRemoteNodeIdentityPath,
  type PersistedRemoteNodeIdentity,
} from '../remote-pairing.ts';
import { validateWsUrl } from './args.ts';
import type { NodeCliMode, RunNodeCliOptions } from './contracts.ts';
import { readPrivateKeyFileStrict, readTokenFileStrict } from './secret-files.ts';

export interface ConnectSubcommandInput {
  nodeId: string;
  explicitNodeId: boolean;
  cliUrl: string | undefined;
  rawUrl: string | undefined;
  cliToken: string | undefined;
  cliTokenFile: string | undefined;
  cliPrivateKeyFile: string | undefined;
  identityFileOpt: string | undefined;
  preloadedPairedIdentity: PersistedRemoteNodeIdentity | null | undefined;
  mode: NodeCliMode;
  transportMode: NodeTransportMode;
  placement: NodePlacement;
  runtimes: RuntimeCapability[];
  explicitAgents: boolean;
  capabilities: string[] | undefined;
  dataDirOpt: string | undefined;
  stateDbOpt: string | undefined;
  tracesDirOpt: string | undefined;
  socketOpt: string | undefined;
  policyFileOpt: string | undefined;
  drainGraceMs: number | undefined;
  json: boolean;
  env: NodeJS.ProcessEnv;
  opts: RunNodeCliOptions;
  writeErr: (chunk: string) => void;
}

export async function runConnectSubcommand(input: ConnectSubcommandInput): Promise<number> {
  const {
    nodeId,
    explicitNodeId,
    cliUrl,
    rawUrl,
    cliToken,
    cliTokenFile,
    cliPrivateKeyFile,
    identityFileOpt,
    preloadedPairedIdentity,
    mode,
    transportMode,
    placement,
    runtimes,
    explicitAgents,
    capabilities,
    dataDirOpt,
    stateDbOpt,
    tracesDirOpt,
    socketOpt,
    policyFileOpt,
    drainGraceMs,
    json,
    env,
    opts,
    writeErr,
  } = input;

  let url = '';
  let effectiveNodeId = nodeId;
  let token: string | undefined;
  let privateKeyPem: string | undefined;
  let pairedIdentityPath: string | undefined;
  const tokenFile = cliTokenFile || env.LEAF_NODE_TOKEN_FILE?.trim() || undefined;
  const privateKeyFile = cliPrivateKeyFile || env.LEAF_NODE_PRIVATE_KEY_FILE?.trim() || undefined;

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
        dataDir: dataDirOpt,
        identityPath: identityFileOpt,
        homeDir: opts.homeDir,
        platform: opts.platform,
        env,
      };
      const paired =
        preloadedPairedIdentity !== undefined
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
      ...(stateDbOpt ? { stateDbPath: stateDbOpt } : {}),
      ...(tracesDirOpt ? { tracesDir: tracesDirOpt } : {}),
      ...(socketOpt ? { socketPath: socketOpt } : {}),
      ...(policyFileOpt ? { policyFilePath: policyFileOpt } : {}),
      ...(drainGraceMs !== undefined ? { drainGraceMs } : {}),
      json,
    });
  }
  writeErr('leaf node connect requires an execution runtime handler (not wired in Milestone A1; use LeafNodeClient with onTurn).\n');
  return 2;
}

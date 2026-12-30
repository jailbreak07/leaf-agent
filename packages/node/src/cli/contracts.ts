import { defaultDrivers } from '@leaf/platform/provider-descriptors';
import type { NodePlacement, NodeTransportMode, RuntimeCapability } from '../protocol.ts';
import type { FetchLike } from '../scan/types.ts';
import type { RuntimeCommandProbe, RuntimeDriverRegistry } from '../setup/index.ts';

export const MAX_TOKEN_FILE_BYTES = 16_384;
export const TOKEN_FORBIDDEN_CHAR_RE = /\s|[\x00-\x1f\x7f]/;

export const STRING_OPTION_KEYS = [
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

export const NODE_CLI_HELP = `leaf node — Leaf Execution Node (1 physical host = 1 node)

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

export type SetupDoctorFetch = FetchLike | undefined;

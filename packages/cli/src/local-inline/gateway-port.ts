import {
  startGateway,
  type GatewayCliModelsProber,
  type GatewayServer,
  type GatewaySlotReauthenticatedHook,
  type GatewayUpdateDrainHook,
} from '../../../gateway/src/index.ts';
import { DEFAULT_CLI_AUTH_CACHE_TTL_MS } from '../../../node/src/index.ts';
import type { LeafUpConfig } from '../config.ts';
import type { InProcessKernelBridge } from '../in-process-bridge.ts';

export function isAddrInUse(
  err: unknown,
  port?: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!err || typeof err !== 'object' || !('code' in err)) return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'EADDRINUSE') return true;
  // On Windows, Hyper-V / WinNAT excluded port ranges or non-exclusive binds fail with EACCES
  // on non-privileged ports (>= 1024); treat it as port-in-use so port probing advances.
  if (
    code === 'EACCES' &&
    platform === 'win32' &&
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= 1024
  ) {
    return true;
  }
  return false;
}

const PREFERRED_AUTO_PORT_START = 17820;
const PREFERRED_AUTO_PORT_END = 17829;

export async function startGatewayWithPortProbe(opts: {
  config: LeafUpConfig;
  bridge: InProcessKernelBridge;
  explicitPort: boolean;
  env: NodeJS.ProcessEnv;
  environmentReady: Promise<void>;
  probeCliModels?: GatewayCliModelsProber;
  onSlotReauthenticated?: GatewaySlotReauthenticatedHook;
  onUpdateDrainChange?: GatewayUpdateDrainHook;
  platform?: NodeJS.Platform;
  startGatewayImpl?: typeof startGateway;
}): Promise<GatewayServer> {
  const { config, bridge, explicitPort, env } = opts;
  const platform = opts.platform ?? process.platform;
  const startGatewayFn = opts.startGatewayImpl ?? startGateway;
  const basePort = config.gatewayPort;
  const autoFallbackAllowed = !explicitPort || env.LEAF_GATEWAY_PORT_AUTO === '1';

  const candidatePorts: number[] = [];
  if (!autoFallbackAllowed || basePort === 0) {
    candidatePorts.push(basePort);
  } else {
    candidatePorts.push(basePort);
    if (basePort >= PREFERRED_AUTO_PORT_START && basePort <= PREFERRED_AUTO_PORT_END) {
      for (let p = PREFERRED_AUTO_PORT_START; p <= PREFERRED_AUTO_PORT_END; p += 1) {
        if (!candidatePorts.includes(p)) candidatePorts.push(p);
      }
      candidatePorts.push(0);
    } else {
      for (let offset = 1; offset < 11; offset += 1) {
        if (basePort + offset <= 65535) {
          candidatePorts.push(basePort + offset);
        }
      }
      candidatePorts.push(0);
    }
  }

  let lastErr: unknown;
  for (let i = 0; i < candidatePorts.length; i += 1) {
    const port = candidatePorts[i]!;
    try {
      return await startGatewayFn({
        host: config.gatewayHost,
        port,
        stateDbPath: config.stateDbPath,
        tracesDir: config.tracesDir,
        socketPath: config.socketPath,
        buildId: config.buildId,
        bridge,
        env,
        cliEnvironmentReady: opts.environmentReady,
        warmCliCatalogs: { initialDelayMs: null, refreshIntervalMs: DEFAULT_CLI_AUTH_CACHE_TTL_MS },
        ...(opts.probeCliModels ? { probeCliModels: opts.probeCliModels } : {}),
        ...(opts.onSlotReauthenticated ? { onSlotReauthenticated: opts.onSlotReauthenticated } : {}),
        ...(opts.onUpdateDrainChange ? { onUpdateDrainChange: opts.onUpdateDrainChange } : {}),
      });
    } catch (err) {
      lastErr = err;
      if (!isAddrInUse(err, port, platform) || i + 1 >= candidatePorts.length) {
        throw err;
      }
    }
  }
  throw lastErr;
}

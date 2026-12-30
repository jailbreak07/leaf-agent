// Gateway node admin RPC client (`requestNodeAdmin`), pairing code minting (`createNodePairingCode`),
// LAN reachability discovery, and human-readable CLI pairing output formatting.

import {
  normalizeGatewayConnectUrl,
  readDesktopLanPassphrase,
} from '../../../platform/src/index.ts';
import {
  DEFAULT_PAIRING_TIMEOUT_MS,
  parseJsonObjectSafe,
  sanitizeDeviceLabel,
  type ControlPlaneEndpoints,
  type CreateNodePairingCodeOptions,
  type CreateNodePairingCodeResult,
} from './contracts.ts';
import {
  describeFetchFailure,
  isLoopbackBaseUrl,
  isLoopbackHost,
  isWildcardBaseUrl,
  isWildcardHost,
  normalizeControlPlaneEndpoints,
  scrubAuthSecrets,
} from './endpoints.ts';

const LOOPBACK_PAIRING_WARNING =
  '当前仅本机回环监听，需先开启局域网监听并重启才能跨机配对。';
const LOOPBACK_RESTART_WARNING =
  '当前仅本机回环监听，局域网监听配置尚未生效，请先重启 Leaf 才能跨机配对。';
const NO_LAN_ADDRESS_WARNING =
  '已开启局域网监听，但未检测到可用的局域网 IPv4 地址；请在另一台设备执行 leaf node pair 时手动填写本机可达 IP 或域名。';

interface GatewayNetworkInfo {
  isLoopback?: boolean;
  lanAddresses: string[];
  publicOrigin?: string;
  port?: number;
  persistedLanEnabled?: boolean;
  restartRequired?: boolean;
}

async function fetchGatewayNetworkInfo(
  baseUrl: string,
  bearerToken: string | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<GatewayNetworkInfo | null> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}/api/nodes`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const raw = await res.text().catch(() => '');
  const body = parseJsonObjectSafe(raw);
  const net = body?.network;
  if (typeof net !== 'object' || net === null || Array.isArray(net)) return null;
  const netObj = net as Record<string, unknown>;
  const lanAddresses = Array.isArray(netObj.lanAddresses)
    ? netObj.lanAddresses
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim())
        .filter((item) => item.length > 0 && !isLoopbackHost(item) && !isWildcardHost(item))
    : [];
  const publicOrigin =
    typeof netObj.publicOrigin === 'string' && netObj.publicOrigin.trim()
      ? netObj.publicOrigin.trim()
      : undefined;
  const port =
    typeof netObj.port === 'number' && Number.isInteger(netObj.port) && netObj.port > 0
      ? netObj.port
      : undefined;
  return {
    ...(typeof netObj.isLoopback === 'boolean' ? { isLoopback: netObj.isLoopback } : {}),
    lanAddresses,
    ...(publicOrigin ? { publicOrigin } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(typeof netObj.persistedLanEnabled === 'boolean' ? { persistedLanEnabled: netObj.persistedLanEnabled } : {}),
    ...(typeof netObj.restartRequired === 'boolean' ? { restartRequired: netObj.restartRequired } : {}),
  };
}

function resolveReachableEndpointsFromNetwork(
  localBaseUrl: string,
  network: GatewayNetworkInfo,
): ControlPlaneEndpoints | null {
  let parsedLocal: URL;
  try {
    parsedLocal = new URL(localBaseUrl);
  } catch {
    return null;
  }
  const subpath = parsedLocal.pathname.replace(/\/+$/, '');
  if (network.publicOrigin) {
    try {
      const originEndpoints = normalizeControlPlaneEndpoints(network.publicOrigin);
      if (!isLoopbackBaseUrl(originEndpoints.baseUrl) && !isWildcardBaseUrl(originEndpoints.baseUrl)) {
        const parsedOrigin = new URL(originEndpoints.baseUrl);
        if (!parsedOrigin.pathname || parsedOrigin.pathname === '/') {
          return normalizeControlPlaneEndpoints(`${originEndpoints.baseUrl}${subpath}`);
        }
        return originEndpoints;
      }
    } catch {
      // Fall back to lanAddresses below.
    }
  }
  const primaryLan = network.lanAddresses[0];
  if (!primaryLan) return null;
  const formattedHost = primaryLan.includes(':') && !primaryLan.startsWith('[') ? `[${primaryLan}]` : primaryLan;
  const port = parsedLocal.port || (network.port ? String(network.port) : '');
  try {
    return normalizeControlPlaneEndpoints(`${parsedLocal.protocol}//${formattedHost}${port ? `:${port}` : ''}${subpath}`);
  } catch {
    return null;
  }
}

export function formatNodePairingCodeHuman(result: CreateNodePairingCodeResult): string {
  const lines = [
    `Pairing code: ${result.code}`,
    `Expires at:   ${new Date(result.expiresAt).toISOString()}`,
  ];
  if (result.deviceLabel) {
    lines.push(`Device label: ${result.deviceLabel}`);
  }
  if (result.pairCommand) {
    lines.push(`Pair command: ${result.pairCommand}`);
  }
  if (result.lanAddresses && result.lanAddresses.length > 1) {
    lines.push(`LAN addresses: ${result.lanAddresses.join(', ')}`);
  }
  if (result.warning) {
    lines.push(`Warning:      ${result.warning}`);
  } else if (!result.pairCommand && (result.loopbackOnly || isLoopbackBaseUrl(result.baseUrl))) {
    lines.push(`Warning:      ${LOOPBACK_PAIRING_WARNING}`);
  }
  return `${lines.join('\n')}\n`;
}

export class NodeAdminAuthError extends Error {
  constructor(message: string) {
    super(message + ' (pass --token, --token-file, or set LEAF_SESSION_TOKEN / LEAF_AUTH_PASSPHRASE on the client and configure LEAF_AUTH_PASSPHRASE on the server)');
  }
}

export async function requestNodeAdmin(
  opts: Omit<CreateNodePairingCodeOptions, 'deviceLabel' | 'ttlMs'>,
  request: { action: 'list' } | { action: 'revoke'; nodeId: string; reason?: string } |
    { action: 'pair'; deviceLabel?: string; ttlMs?: number },
) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(100, Math.floor(opts.timeoutMs ?? DEFAULT_PAIRING_TIMEOUT_MS));
  const rawEndpoints = normalizeControlPlaneEndpoints(opts.url);
  const endpoints = isWildcardBaseUrl(rawEndpoints.baseUrl)
    ? normalizeControlPlaneEndpoints(normalizeGatewayConnectUrl(rawEndpoints.baseUrl))
    : rawEndpoints;
  const route = request.action === 'pair' ? '/pair/start'
    : request.action === 'revoke' ? `/${encodeURIComponent(request.nodeId)}/revoke` : '';
  const operation = request.action === 'pair' ? 'create pairing code'
    : request.action === 'list' ? 'list nodes' : 'revoke node';
  const { action } = request;
  const payload = request.action === 'pair'
    ? { deviceLabel: request.deviceLabel, ttlMs: request.ttlMs }
    : request.action === 'revoke' ? { reason: request.reason } : undefined;
  let bearerToken = opts.authToken?.trim() || undefined;
  const passphrase = opts.passphrase?.trim() ||
    (!bearerToken && opts.localDataDir && isLoopbackBaseUrl(endpoints.baseUrl)
      ? readDesktopLanPassphrase(opts.localDataDir) : undefined);
  if (!bearerToken && passphrase) {
    let loginRes: Response;
    try {
      loginRes = await fetchImpl(`${endpoints.baseUrl}/api/session`, {
        redirect: 'error',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ passphrase }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err: unknown) {
      const msg = scrubAuthSecrets(describeFetchFailure(err, timeoutMs), bearerToken, passphrase);
      throw new Error(`Failed to authenticate with "${endpoints.baseUrl}": ${msg}`);
    }
    const loginRaw = await loginRes.text().catch(() => '');
    const loginBody = parseJsonObjectSafe(loginRaw);
    if (!loginRes.ok) {
      const serverCode = typeof loginBody?.code === 'string' ? loginBody.code : '';
      const rawDetail =
        typeof loginBody?.error === 'string' && loginBody.error.length > 0
          ? loginBody.error
          : loginRaw.length > 0
            ? loginRaw
            : loginRes.statusText || 'authentication rejected';
      const detail = scrubAuthSecrets(rawDetail, bearerToken, passphrase).slice(0, 200);
      const Failure = loginRes.status === 401 || loginRes.status === 403 ? NodeAdminAuthError : Error;
      throw new Failure(
        `Gateway session login failed (${loginRes.status}${serverCode ? ` ${serverCode}` : ''}): ${detail}`,
      );
    }
    const sessionToken = typeof loginBody?.token === 'string' ? loginBody.token.trim() : '';
    if (!sessionToken) {
      throw new Error('Gateway session login returned an invalid payload (missing token)');
    }
    bearerToken = sessionToken;
  }

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (bearerToken) {
    headers.Authorization = `Bearer ${bearerToken}`;
  }

  let res: Response;
  try {
    res = await fetchImpl(`${endpoints.baseUrl}/api/nodes${route}`, {
      method: action === 'list' ? 'GET' : 'POST',
      headers,
      ...(action === 'list' ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err: unknown) {
    const msg = scrubAuthSecrets(describeFetchFailure(err, timeoutMs), bearerToken, passphrase);
    throw new Error(`${action === 'pair' ? 'Pairing code request' : `Failed to ${operation}: request`} to "${endpoints.baseUrl}" failed: ${msg}`);
  }

  const rawBody = await res.text().catch(() => '');
  const parsedBody = parseJsonObjectSafe(rawBody);
  if (!res.ok) {
    const serverCode = typeof parsedBody?.code === 'string' ? parsedBody.code.slice(0, 64) : '';
    const rawDetail =
      typeof parsedBody?.error === 'string' && parsedBody.error.length > 0
        ? parsedBody.error
        : rawBody.length > 0
          ? rawBody
          : res.statusText || 'request rejected';
    const safeDetail = scrubAuthSecrets(rawDetail, bearerToken, passphrase).slice(0, 200);
    const Failure = res.status === 401 || res.status === 403 ? NodeAdminAuthError : Error;
    throw new Failure(
      `Failed to ${operation} (${res.status}${serverCode ? ` ${serverCode}` : ''}): ${safeDetail}`,
    );
  }

  return { endpoints, parsedBody, bearerToken };
}

/**
 * Mints a single-use remote node pairing code via `POST ${baseUrl}/api/nodes/pair/start`.
 * Supports unauthenticated local mode, explicit Bearer token, or `LEAF_AUTH_PASSPHRASE` session login.
 */
export async function createNodePairingCode(
  opts: CreateNodePairingCodeOptions,
): Promise<CreateNodePairingCodeResult> {
  const deviceLabel = sanitizeDeviceLabel(opts.deviceLabel);

  let ttlMs: number | undefined;
  if (opts.ttlMs !== undefined) {
    if (typeof opts.ttlMs !== 'number' || !Number.isFinite(opts.ttlMs) || opts.ttlMs < 1) {
      throw new Error('Invalid ttlMs: expected a positive integer');
    }
    ttlMs = Math.trunc(opts.ttlMs);
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(100, Math.floor(opts.timeoutMs ?? DEFAULT_PAIRING_TIMEOUT_MS));
  const { endpoints, parsedBody, bearerToken } = await requestNodeAdmin(opts, {
    action: 'pair',
    ...(deviceLabel ? { deviceLabel } : {}),
    ...(ttlMs !== undefined ? { ttlMs } : {}),
  });
  const pairId = typeof parsedBody?.pairId === 'string' ? parsedBody.pairId.trim() : '';
  const code = typeof parsedBody?.code === 'string' ? parsedBody.code.trim() : '';
  const createdAt = typeof parsedBody?.createdAt === 'number' && Number.isFinite(parsedBody.createdAt)
    ? Math.trunc(parsedBody.createdAt)
    : 0;
  const expiresAt = typeof parsedBody?.expiresAt === 'number' && Number.isFinite(parsedBody.expiresAt)
    ? Math.trunc(parsedBody.expiresAt)
    : 0;
  const resolvedLabel = typeof parsedBody?.deviceLabel === 'string' ? parsedBody.deviceLabel : null;

  if (!parsedBody || parsedBody.ok !== true || !pairId || !code || expiresAt <= 0) {
    throw new Error('Control plane returned an invalid pairing code payload');
  }

  let displayEndpoints = endpoints;
  let pairCommand: string | null = `leaf node pair --url ${displayEndpoints.baseUrl} --code ${code}`;
  let loopbackOnly = false;
  let lanAddresses: string[] | undefined;
  let warning: string | undefined;

  if (isLoopbackBaseUrl(endpoints.baseUrl) || isWildcardBaseUrl(opts.url)) {
    const network = await fetchGatewayNetworkInfo(endpoints.baseUrl, bearerToken, fetchImpl, timeoutMs);
    if (network?.isLoopback === false) {
      const reachable = resolveReachableEndpointsFromNetwork(endpoints.baseUrl, network);
      if (reachable) {
        displayEndpoints = reachable;
        pairCommand = `leaf node pair --url ${displayEndpoints.baseUrl} --code ${code}`;
        if (network.lanAddresses.length > 0) {
          lanAddresses = network.lanAddresses;
        }
      } else {
        pairCommand = null;
        warning = NO_LAN_ADDRESS_WARNING;
      }
    } else {
      loopbackOnly = true;
      pairCommand = null;
      warning =
        network?.persistedLanEnabled && network.restartRequired
          ? LOOPBACK_RESTART_WARNING
          : LOOPBACK_PAIRING_WARNING;
    }
  }

  return {
    pairId,
    code,
    createdAt,
    expiresAt,
    deviceLabel: resolvedLabel,
    baseUrl: displayEndpoints.baseUrl,
    wsUrl: displayEndpoints.wsUrl,
    pairCommand,
    ...(loopbackOnly ? { loopbackOnly: true } : {}),
    ...(lanAddresses ? { lanAddresses } : {}),
    ...(warning ? { warning } : {}),
  };
}

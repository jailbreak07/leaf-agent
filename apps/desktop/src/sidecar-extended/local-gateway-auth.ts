/** Local loopback and host-interface Gateway URL validation and session authentication. */
import net from 'node:net';
import os from 'node:os';
import { HostBridgeError } from '../../../../packages/platform/src/desktop-contracts/contracts.ts';

const IPV4_LOOPBACK_RE = /^127(?:\.\d{1,3}){3}$/;

// The Rust host binds one managed Gateway per sidecar process. Keep the credential
// separate from process.env so CLI probes and paired WSS dispatch never inherit it.
let localSession: { base: string; token: () => Promise<string> } | undefined;

export function bindLocalGatewaySession(
  base: string | null,
  passphrase?: string,
  opts?: {
    readonly networkInterfaces?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<void> | undefined {
  if (!passphrase) {
    localSession = undefined;
    return;
  }
  if (!base || !isLocalGatewayUrl(base, opts?.networkInterfaces) || new URL(base).origin !== base) {
    throw new HostBridgeError('fail_closed', '本机 Gateway 鉴权仅支持回环或本机网卡地址');
  }
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const login = async () => {
    // JSON also supports passphrases that cannot be encoded as HTTP header values.
    const response = await fetchImpl(`${base}/api/session`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(2_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ passphrase }),
    });
    const result = (await response.json()) as { token?: unknown; session?: { role?: string } };
    if (!response.ok || result.session?.role !== 'owner' || typeof result.token !== 'string' || !result.token) {
      throw new Error();
    }
    return result.token;
  };
  let pending: Promise<string> | undefined;
  let renewAt = 0;
  localSession = {
    base,
    token() {
      if (!pending || Date.now() >= renewAt) {
        // Share concurrent logins and renew before Gateway's 30-day session expires.
        renewAt = Date.now() + 29 * 86_400_000;
        pending = login().catch(() => {
          pending = undefined;
          throw new HostBridgeError('fail_closed', '本机 Gateway 鉴权失败');
        });
      }
      return pending;
    },
  };
  // Install synchronously so queued panic requests wait on this same login.
  return localSession.token().then(() => undefined);
}

export async function buildLocalGatewayHeaders(
  env: NodeJS.ProcessEnv,
  gatewayBase: string,
  opts?: { readonly jsonBody?: boolean },
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    accept: 'application/json',
  };
  if (opts?.jsonBody) {
    headers['content-type'] = 'application/json';
  }
  const token =
    env === process.env && localSession?.base === gatewayBase
      ? await localSession.token()
      : env.LEAF_GATEWAY_TOKEN?.trim();
  if (token) {
    headers.authorization = `Bearer ${token}`;
  }
  return headers;
}

function normalizeIpLiteral(raw: string): string | null {
  const stripped = raw.trim().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  if (!stripped) return null;
  const family = net.isIP(stripped);
  if (family === 4) {
    try {
      const host = new URL(`http://${stripped}/`).hostname.toLowerCase();
      return host === '0.0.0.0' ? null : host;
    } catch {
      return null;
    }
  }
  if (family === 6) {
    try {
      const host = new URL(`http://[${stripped}]/`).hostname.toLowerCase().replace(/^\[|\]$/g, '');
      return host === '::' ? null : host;
    } catch {
      return null;
    }
  }
  return null;
}

function isLoopbackGatewayUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || IPV4_LOOPBACK_RE.test(host);
  } catch {
    return false;
  }
}

/**
 * Returns true when `raw` targets a literal IPv4/IPv6 address assigned to one of this host's
 * own network interfaces (e.g. an explicit LAN or Tailscale NIC IP bound via `LEAF_GATEWAY_HOST`).
 * Rejects hostnames (preventing DNS rebinding), unspecified wildcards (`0.0.0.0`/`::`), and remote IPs.
 */
function isLocalInterfaceGatewayUrl(
  raw: string,
  networkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces,
): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const candidateIp = normalizeIpLiteral(parsed.hostname);
    if (!candidateIp) return false;
    const interfaces = networkInterfaces();
    for (const entries of Object.values(interfaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        if (!entry?.address) continue;
        if (normalizeIpLiteral(entry.address) === candidateIp) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function isLocalGatewayUrl(
  raw: string,
  networkInterfaces: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces,
): boolean {
  return isLoopbackGatewayUrl(raw) || isLocalInterfaceGatewayUrl(raw, networkInterfaces);
}

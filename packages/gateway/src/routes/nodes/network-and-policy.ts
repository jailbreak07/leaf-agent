// Shared LAN discovery, persisted LAN config, auto node-dispatch policy, and remote-node identity helpers.

import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { NodeCredentialRecord } from '../../../../kernel/src/index.ts';
import { loadRemoteNodeIdentity, resolveRemoteNodeIdentityPath } from '../../../../node/src/index.ts';
import {
  DESKTOP_LAN_BIND_FILENAME,
  MIN_LAN_PASSPHRASE_LENGTH,
  PolicyStore,
  readDesktopLanPassphrase,
  readRegularFileStrictSync,
  resolveDataDirFromSqliteDb,
} from '../../../../platform/src/index.ts';
import { isSqliteExclusivelyLocked } from '../../../../store/src/index.ts';
import { isSecureRequest, resolveClientIp, sendError, type SessionState } from '../../auth.ts';
import { isLoopbackAddress } from '../../config.ts';
import type { RouteContext } from '../context.ts';

export const AUTO_ENABLED_NODE_DISPATCH_MODE = 'canary' as const;
export const AUTO_NODE_DISPATCH_LAN_ACTOR = 'nodes.lan-config';
export const AUTO_NODE_DISPATCH_PAIR_ACTOR = 'nodes.pair-exchange';

export function requireMethod(res: ServerResponse, method: string, expected: 'GET' | 'POST' | 'DELETE'): boolean {
  if (method === expected) return true;
  res.setHeader('Allow', expected);
  sendError(res, 405, 'METHOD_NOT_ALLOWED', `Expected ${expected}`);
  return false;
}

export function sanitizeCredential(c: NodeCredentialRecord): Record<string, unknown> {
  return {
    nodeId: c.nodeId,
    credentialId: c.credentialId,
    keyAlg: c.keyAlg,
    status: c.status,
    deviceLabel: c.deviceLabel,
    os: c.os,
    arch: c.arch,
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt,
    revokedAt: c.revokedAt,
    revokeReason: c.revokeReason,
  };
}

function classifyPrivateLanIpv4(address: string): 'rfc1918' | 'cgnat' | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  const [a, b] = octets as [number, number, number, number];
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return 'rfc1918';
  }
  // RFC6598 CGNAT / Tailscale 100.64.0.0/10
  if (a === 100 && b >= 64 && b <= 127) {
    return 'cgnat';
  }
  return null;
}

// Rank physical private LAN first, then other private interfaces, then encrypted mesh/VPN tunnels,
// then local container/VM bridges. Public routable IPv4s are excluded before ranking.
function pairingAddressRank(name: string, kind: 'rfc1918' | 'cgnat'): number {
  if (/^(docker|br-|br\d|bridge|veth(?!ernet)|virbr|vboxnet|vmnet|vmware|podman|cni)/i.test(name)) return 3;
  if (/^(tailscale|wg|wireguard|utun|tun|tap|zt|zerotier|vpn|ppp)/i.test(name) || kind === 'cgnat') return 2;
  const physical = /^(en|eth|wl|wi-?fi|以太网|无线局域网)/i.test(name);
  return physical ? 0 : 1;
}

export function listPrivateLanIpv4Addresses(): string[] {
  const ranks = new Map<string, number>();
  try {
    const ifaces = os.networkInterfaces();
    for (const [name, entries] of Object.entries(ifaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        if (!entry || entry.internal) continue;
        const family = String(entry.family);
        if (family !== 'IPv4' && family !== '4') continue;
        const addr = entry.address?.trim();
        if (!addr) continue;
        const kind = classifyPrivateLanIpv4(addr);
        if (!kind) continue;
        ranks.set(addr, Math.min(ranks.get(addr) ?? Infinity, pairingAddressRank(name, kind)));
      }
    }
  } catch {
    // Non-fatal in restricted sandbox environments.
  }
  return [...ranks]
    .sort(([a, rankA], [b, rankB]) => rankA - rankB || a.localeCompare(b))
    .map(([address]) => address);
}

// The listener may be local even when the Console has a routable HTTPS origin.
// Only advertise an authority safe to include in the copied CLI command.
export function resolvePairingOrigin(req: IncomingMessage, ctx: RouteContext): string | undefined {
  const host = req.headers.host;
  if (!host || !isSecureRequest(req, ctx.config.trustProxy)) return;
  if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i.test(host)) return;
  const url = URL.parse(`https://${host}`);
  if (!url) return;
  const name = url.hostname.replace(/\.$/, '');
  if (isLoopbackAddress(name) || name.endsWith('.localhost') || name === '0.0.0.0' || name === '[::]') return;
  return url.origin;
}

export function resolveEffectivePort(req: IncomingMessage, configPort: number): number | null {
  const sockPort = (req.socket as { localPort?: number } | undefined)?.localPort;
  if (typeof sockPort === 'number' && Number.isFinite(sockPort) && sockPort > 0) {
    return sockPort;
  }
  const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  const portMatch = rawHost.match(/:(\d+)$/);
  if (portMatch) {
    const parsed = Number.parseInt(portMatch[1]!, 10);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 65535) return parsed;
  }
  return Number.isFinite(configPort) && configPort > 0 ? configPort : null;
}

export function resolveGatewayDataDir(ctx: RouteContext): string {
  const envDir = ctx.env?.LEAF_DATA_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  const dbDir = resolveDataDirFromSqliteDb(ctx.store.db);
  if (dbDir) return dbDir;
  if (ctx.config.settingsPath) return path.dirname(path.resolve(ctx.config.settingsPath));
  return path.dirname(path.resolve(ctx.config.stateDbPath));
}

export function assertOwnerOrLoopbackLocal(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  session: SessionState,
): boolean {
  if (session.role === 'owner') return true;
  if (session.role === 'local') {
    const remoteAddr = (req.socket as { remoteAddress?: string } | undefined)?.remoteAddress;
    if (!remoteAddr) return true;
    const clientIp = resolveClientIp(req, ctx.config.trustProxy);
    if (isLoopbackAddress(clientIp)) return true;
  }
  sendError(res, 403, 'FORBIDDEN', '需要管理员登录会话或本机回环访问权限');
  return false;
}

function readPersistedLanBindOverride(dataDir: string): boolean | null {
  try {
    const raw = readRegularFileStrictSync(path.join(dataDir, DESKTOP_LAN_BIND_FILENAME), {
      maxBytes: 8192,
      forbiddenModeMask: 0o077,
    });
    const parsed = JSON.parse(raw.trim()) as { enabled?: unknown } | null;
    return typeof parsed?.enabled === 'boolean' ? parsed.enabled : null;
  } catch {
    return null;
  }
}

export function readPersistedLanConfigState(
  dataDir: string,
  env?: NodeJS.ProcessEnv,
): { enabled: boolean; override: boolean | null; hasPassphrase: boolean } {
  const override = readPersistedLanBindOverride(dataDir);
  const enabled = override === true;
  const hasPassphrase = (env?.LEAF_AUTH_PASSPHRASE?.trim().length ?? 0) >= MIN_LAN_PASSPHRASE_LENGTH ||
    Boolean(readDesktopLanPassphrase(dataDir));
  return { enabled, override, hasPassphrase };
}

function resolveGatewayPolicyStore(ctx: RouteContext, dataDir: string): PolicyStore {
  return (
    ctx.config.policyStore ??
    new PolicyStore({
      policyFilePath: ctx.config.policyFilePath,
      dataDir,
      env: ctx.env ?? process.env,
      warnStream: { write: () => true },
    })
  );
}

/**
 * Auto-enables `runtimePolicy.nodeDispatch.mode = "canary"` when LAN pairing is enabled or a
 * remote node completes pairing on a fresh install where `nodeDispatch.mode` was never explicitly
 * configured. Preserves any explicit operator setting (including explicit `"off"`). Single-machine
 * installs without pairing stay at default `"off"` for zero local Runner fallback overhead.
 */
export function ensureNodeDispatchEnabledForPairing(ctx: RouteContext, actorId: string): void {
  const dataDir = resolveGatewayDataDir(ctx);
  const policyStore = resolveGatewayPolicyStore(ctx, dataDir);
  try {
    const snap = policyStore.getSnapshot({ force: true });
    if (snap.stale) return;
    if (snap.policy.runtimePolicy?.nodeDispatch?.mode !== undefined) return;
    policyStore.update(
      { runtimePolicy: { nodeDispatch: { mode: AUTO_ENABLED_NODE_DISPATCH_MODE } } },
      { actorId, expectedRevision: snap.revision },
    );
  } catch {
    // Best-effort: never fail LAN pairing or credential exchange if policy.json is read-only.
  }
}

export async function maybeDisableAutoNodeDispatchForLanOff(ctx: RouteContext): Promise<void> {
  const dataDir = resolveGatewayDataDir(ctx);
  const policyStore = resolveGatewayPolicyStore(ctx, dataDir);
  try {
    const snap = policyStore.getSnapshot({ force: true });
    if (snap.stale) return;
    if (snap.policy.runtimePolicy?.nodeDispatch?.mode !== AUTO_ENABLED_NODE_DISPATCH_MODE) return;
    if (snap.updatedBy !== AUTO_NODE_DISPATCH_LAN_ACTOR) return;
    if (ctx.bridge.listNodeCredentials) {
      const credRes = await ctx.bridge.listNodeCredentials();
      if (credRes.credentials.some((c) => c.status === 'active')) return;
    }
    policyStore.update(
      {},
      {
        actorId: AUTO_NODE_DISPATCH_LAN_ACTOR,
        expectedRevision: snap.revision,
        unsetPaths: ['runtimePolicy.nodeDispatch.mode'],
      },
    );
  } catch {
    // Best-effort: never fail LAN disable if policy.json is read-only.
  }
}

function probeCliRemoteNodeConnection(
  identityPath: string,
  wsUrl: string,
  nodeId: string,
): { state: 'connected' | 'connecting'; owner: 'cli' } | undefined {
  const key = createHash('sha256').update(JSON.stringify([wsUrl, nodeId])).digest('hex');
  const prefix = path.join(path.dirname(identityPath), 'node-' + key);
  if (!isSqliteExclusivelyLocked(prefix + '.cli.lock')) return undefined;
  return {
    state: isSqliteExclusivelyLocked(prefix + '.wss.lock') ? 'connected' : 'connecting',
    owner: 'cli',
  };
}

export function readRemoteNodeIdentitySummary(
  dataDir: string,
  env?: NodeJS.ProcessEnv,
): {
  nodeId: string;
  baseUrl: string;
  wsUrl: string;
  deviceLabel: string | null;
  pairedAt: number;
  connection?: {
    state: 'connected' | 'connecting';
    owner: 'cli';
  };
} | null {
  try {
    const identity = loadRemoteNodeIdentity({ dataDir, env });
    if (!identity) return null;
    const identityPath = resolveRemoteNodeIdentityPath({ dataDir, env });
    const connection = probeCliRemoteNodeConnection(identityPath, identity.wsUrl, identity.nodeId);
    return {
      nodeId: identity.nodeId,
      baseUrl: identity.baseUrl,
      wsUrl: identity.wsUrl,
      deviceLabel: identity.deviceLabel ?? null,
      pairedAt: identity.pairedAt,
      ...(connection ? { connection } : {}),
    };
  } catch {
    return null;
  }
}

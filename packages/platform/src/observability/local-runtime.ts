// Local runtime endpoint URL normalization, `local-inline.json` / desktop port discovery,
// process owner liveness validation, and multi-process runner health parsing.

import fs from 'node:fs';
import path from 'node:path';
import { isProcessAlive } from '../file-lock.ts';
import { readProcessIdentity } from '../process-table-probe.ts';
import type { LocalRuntimeRunnersState, ResolveDiagGatewayUrlOptions } from './types.ts';

export const DEFAULT_LOCAL_GATEWAY_PORT = 3140;
export const DEFAULT_LOCAL_GATEWAY_URL = `http://127.0.0.1:${DEFAULT_LOCAL_GATEWAY_PORT}`;

export const MAX_LOCAL_RUNTIME_STATE_BYTES = 64 * 1024;
const LOCAL_RUNTIME_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

// URL canonicalizes all IPv6 unspecified addresses (including [::0]) to [::].
// Only rewrite connection targets. Bind hosts still control auth and LAN discovery.
function useGatewayLoopback(parsed: URL): boolean {
  if (parsed.hostname === '0.0.0.0') parsed.hostname = '127.0.0.1';
  else if (parsed.hostname === '[::]') parsed.hostname = '[::1]';
  else return false;
  return true;
}

export function normalizeGatewayConnectUrl(raw: string): string {
  // Older clients interpolated a bare :: host as http://:::port.
  const parsed = URL.parse(raw.replace(/^(https?:\/\/):::(\d+)(?=\/|$)/i, '$1[::]:$2'));
  if (!parsed || !useGatewayLoopback(parsed)) return raw;
  return parsed.href === parsed.origin + '/' ? parsed.origin : parsed.href;
}

export function formatGatewayConnectUrl(host: string, port: number | string): string {
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return normalizeGatewayConnectUrl(`http://${urlHost}:${port}`);
}

function normalizeLoopbackRuntimeGatewayUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\\\0]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  if (parsed.port) {
    const port = Number.parseInt(parsed.port, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  useGatewayLoopback(parsed);
  if (!LOCAL_RUNTIME_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  return parsed.origin;
}

export function isRuntimeOwnerAlive(pid: number, ownerStartTime?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff) return false;
  if (!isProcessAlive(pid)) return false;
  if (ownerStartTime) {
    const identity = readProcessIdentity(pid);
    if (identity && identity.startTime !== ownerStartTime) return false;
  }
  return true;
}

export function parseLocalRuntimeRunnersState(raw: unknown): LocalRuntimeRunnersState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.configured !== 'number' ||
    !Number.isInteger(obj.configured) ||
    obj.configured < 0 ||
    typeof obj.active !== 'number' ||
    !Number.isInteger(obj.active) ||
    obj.active < 0
  ) {
    return undefined;
  }
  const circuitOpenRunners = Array.isArray(obj.circuitOpenRunners)
    ? obj.circuitOpenRunners
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 64)
    : [];
  const circuitOpen = obj.circuitOpen === true || circuitOpenRunners.length > 0;
  const degraded = obj.degraded === true || (obj.configured > 0 && (obj.active === 0 || circuitOpen));
  const recovering = obj.recovering === true;
  const nextRecoveryAt =
    typeof obj.nextRecoveryAt === 'number' && Number.isFinite(obj.nextRecoveryAt) && obj.nextRecoveryAt > 0
      ? Math.trunc(obj.nextRecoveryAt)
      : null;
  return {
    configured: obj.configured,
    active: obj.active,
    degraded,
    circuitOpen,
    circuitOpenRunners,
    recovering,
    nextRecoveryAt,
  };
}

/**
 * Passive, read-only lookup of live multi-process runner supervisor health from
 * `<dataDir>/run/local-inline.json`. Fail-closed on symlinks, stale dead owners,
 * or mismatched `--leaf-instance` UUIDs.
 */
export function readLocalRuntimeRunnersHealth(
  dataDir: string,
  opts: { instance?: string } = {},
): LocalRuntimeRunnersState | null {
  const statePath = path.join(path.resolve(dataDir), 'run', 'local-inline.json');
  try {
    const st = fs.lstatSync(statePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_LOCAL_RUNTIME_STATE_BYTES) {
      return null;
    }
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    const pid = typeof raw.pid === 'number' ? raw.pid : NaN;
    const ownerStartTime = typeof raw.ownerStartTime === 'string' && raw.ownerStartTime ? raw.ownerStartTime : undefined;
    if (!isRuntimeOwnerAlive(pid, ownerStartTime)) return null;
    if (opts.instance && typeof raw.instance === 'string' && raw.instance !== opts.instance) {
      return null;
    }
    return parseLocalRuntimeRunnersState(raw.runners) ?? null;
  } catch {
    return null;
  }
}

/**
 * Reads the live loopback Gateway origin for a specific Leaf instance from `<dataDir>/run/local-inline.json`
 * (with `<dataDir>/run/desktop-local-runtime.pid` + `<dataDir>/desktop-port` fallback), matching `leaf status`
 * and `leaf doctor`. Fail-closed on symlinks, stale dead PIDs, port `0`, or non-loopback SSRF targets.
 */
export function readLocalRuntimeGatewayUrl(dataDir: string): string | null {
  const resolvedDir = path.resolve(dataDir);
  const statePath = path.join(resolvedDir, 'run', 'local-inline.json');
  try {
    const st = fs.lstatSync(statePath);
    if (!st.isSymbolicLink() && st.isFile() && st.size > 0 && st.size <= MAX_LOCAL_RUNTIME_STATE_BYTES) {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
      const pid = typeof raw.pid === 'number' ? raw.pid : NaN;
      const ownerStartTime = typeof raw.ownerStartTime === 'string' && raw.ownerStartTime ? raw.ownerStartTime : undefined;
      if (isRuntimeOwnerAlive(pid, ownerStartTime)) {
        const rawPort = typeof raw.port === 'number' && Number.isInteger(raw.port) ? raw.port : null;
        if (rawPort !== null && (rawPort < 1 || rawPort > 65535)) {
          // Startup placeholder (e.g. port 0 before Gateway binds) is not connectable yet.
          return null;
        }
        if (typeof raw.gatewayUrl === 'string' && raw.gatewayUrl.trim()) {
          const normalized = normalizeLoopbackRuntimeGatewayUrl(raw.gatewayUrl);
          if (normalized) return normalized;
        }
        if (rawPort !== null) {
          const rawHost = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : '127.0.0.1';
          const normalized = normalizeLoopbackRuntimeGatewayUrl(formatGatewayConnectUrl(rawHost, rawPort));
          if (normalized) return normalized;
        }
      }
    }
  } catch {
    // Missing or unreadable runtime state; fall through to desktop fallback / default
  }

  // Desktop fallback: `<dataDir>/run/desktop-local-runtime.pid` + `<dataDir>/desktop-port`
  try {
    const pidPath = path.join(resolvedDir, 'run', 'desktop-local-runtime.pid');
    const pidStat = fs.lstatSync(pidPath);
    if (!pidStat.isSymbolicLink() && pidStat.isFile() && pidStat.size > 0 && pidStat.size <= MAX_LOCAL_RUNTIME_STATE_BYTES) {
      const parsedPid = JSON.parse(fs.readFileSync(pidPath, 'utf8')) as { runtimePid?: unknown };
      if (typeof parsedPid.runtimePid === 'number' && isRuntimeOwnerAlive(parsedPid.runtimePid)) {
        const portPath = path.join(resolvedDir, 'desktop-port');
        const portStat = fs.lstatSync(portPath);
        if (!portStat.isSymbolicLink() && portStat.isFile() && portStat.size > 0 && portStat.size <= 64) {
          const port = Number.parseInt(fs.readFileSync(portPath, 'utf8').trim(), 10);
          if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
            return `http://127.0.0.1:${port}`;
          }
        }
      }
    }
  } catch {
    // Ignore missing desktop fallback
  }

  return null;
}

/**
 * Shared diagnostics Gateway URL resolver for both `ctx status --diag` and Kernel `system.diagnostics`:
 * 1. Explicit `--gateway` flag
 * 2. `LEAF_GATEWAY_BASE_URL` / `LEAF_GATEWAY_URL`
 * 3. `LEAF_GATEWAY_PORT` (1..65535; skips `0`) + `LEAF_GATEWAY_HOST`
 * 4. Live `<dataDir>/run/local-inline.json` (or desktop port fallback)
 * 5. Canonical default `http://127.0.0.1:3140`
 */
export function resolveDiagGatewayUrl(opts: ResolveDiagGatewayUrlOptions = {}): string {
  const env = opts.env ?? {};
  const explicit =
    opts.explicitGatewayUrl?.trim() ||
    env.LEAF_GATEWAY_BASE_URL?.trim() ||
    env.LEAF_GATEWAY_URL?.trim();
  if (explicit) return normalizeGatewayConnectUrl(explicit);

  const rawPort = env.LEAF_GATEWAY_PORT?.trim();
  if (rawPort && /^\d+$/.test(rawPort)) {
    const port = Number.parseInt(rawPort, 10);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      const rawHost = env.LEAF_GATEWAY_HOST?.trim() || '127.0.0.1';
      return formatGatewayConnectUrl(rawHost, port);
    }
  }

  const candidateDataDir =
    opts.dataDir?.trim() ||
    env.LEAF_DATA_DIR?.trim() ||
    (env.LEAF_STATE_DB?.trim() ? path.dirname(path.resolve(env.LEAF_STATE_DB.trim())) : '');
  if (candidateDataDir) {
    const runtimeUrl = readLocalRuntimeGatewayUrl(candidateDataDir);
    if (runtimeUrl) return runtimeUrl;
  }

  return opts.defaultUrl ?? DEFAULT_LOCAL_GATEWAY_URL;
}

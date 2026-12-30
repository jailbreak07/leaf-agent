import { isIPv6 } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readEnvVar, type PolicyStore } from '../../../platform/src/index.ts';

export type TrustProxySetting = boolean | 'loopback';

export interface GatewayConfig {
  host: string;
  port: number;
  stateDbPath: string;
  tracesDir: string;
  attachmentsDir: string;
  uploadsDir: string;
  settingsPath: string;
  providerKeysPath?: string;
  channelsVaultPath?: string;
  policyFilePath?: string;
  readonly policyStore?: PolicyStore;
  socketPath: string;
  workFileRoots: string[];
  /** File previews and attachments only. Never use historical roots for project discovery. */
  readonly fileReadRoots?: string[];
  readonly historicalWorkFileRoots?: string[];
  workPathAliases: Record<string, string>;
  canonicalDeliverableHost: string;
  availableModels: string[];
  defaultModel: string | null;
  buildId: string;
  consoleDistDir: string | null;
  consoleBaseUrl: string | null;
  deliverableShard: string | null;
  pluginsConfigPath: string | null;
  authPassphrase: string | null;
  editorToken: string | null;
  sessionSecret: string;
  requireAuth: boolean;
  trustProxy: TrustProxySetting;
  autoLoopbackHttps: boolean;
  ssePollMs: number;
  sseHeartbeatMs: number;
  busyTimeoutMs: number;
  sqliteCacheSizeKb: number;
  maxBodyBytes: number;
  maxUploadBytes: number;
  readonly maxImageUploadBytes: number;
}

export const DEFAULT_GATEWAY_HOST = '127.0.0.1';

const WINDOWS_FILE_URL_PATH_RE = /^\/[A-Za-z]:(?:\/|$)/;
const DELIVERABLE_SHARD_RE = /^[a-z0-9_-]{1,16}$/;

export function parseIntEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) {
    throw new Error(`Invalid env ${key}=${JSON.stringify(raw)} (expected integer >= ${min})`);
  }
  return parsed;
}

export function resolveDbDir(
  stateDbPath: string,
  fallbackDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (stateDbPath === ':memory:') return fallbackDir;
  if (stateDbPath.startsWith('file:')) {
    const [withoutQuery, query = ''] = stateDbPath.split('?');
    if (!withoutQuery?.startsWith('file:/') || /(?:^|&)mode=memory(?:&|$)/i.test(query)) {
      return fallbackDir;
    }
    try {
      const url = new URL(withoutQuery);
      if (url.protocol === 'file:') {
        const hasRemoteHost = Boolean(url.hostname && url.hostname !== 'localhost');
        if (hasRemoteHost && platform !== 'win32') {
          return fallbackDir;
        }
        const useWindows =
          platform === 'win32' || (!hasRemoteHost && WINDOWS_FILE_URL_PATH_RE.test(url.pathname));
        const fsPath = fileURLToPath(url, { windows: useWindows });
        if (fsPath) {
          return useWindows ? path.win32.dirname(fsPath) : path.posix.dirname(fsPath);
        }
      }
    } catch {
      // Fall back to dataDir for non-standard SQLite file: URIs
    }
    return fallbackDir;
  }
  return path.dirname(stateDbPath);
}

export function parseBoolEnv(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: boolean,
): boolean {
  const raw = readEnvVar(env, key);
  if (raw === undefined || raw.trim() === '') return fallback;
  const lower = raw.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  throw new Error(`Invalid env ${key}=${JSON.stringify(raw)} (expected boolean)`);
}

export function parseTrustProxyEnv(env: NodeJS.ProcessEnv): TrustProxySetting {
  const raw = env.LEAF_TRUST_PROXY;
  if (raw === undefined || raw.trim() === '') return false;
  const lower = raw.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  if (lower === 'loopback') return 'loopback';
  throw new Error(`Invalid env LEAF_TRUST_PROXY=${JSON.stringify(raw)} (expected boolean or "loopback")`);
}

export function parseDeliverableShard(
  overrides: Partial<GatewayConfig>,
  env: NodeJS.ProcessEnv,
): string | null {
  const raw = overrides.deliverableShard !== undefined
    ? overrides.deliverableShard
    : env.LEAF_DELIVERABLE_SHARD;
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return null;
  if (typeof raw !== 'string' || !DELIVERABLE_SHARD_RE.test(raw.trim())) {
    throw new Error(`Invalid LEAF_DELIVERABLE_SHARD=${JSON.stringify(raw)} (expected 1-16 lowercase letters, digits, '_' or '-')`);
  }
  return raw.trim();
}

export function resolveEnvHome(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}

export function parseAvailableModels(env: NodeJS.ProcessEnv): string[] {
  const models: string[] = [];
  const add = (m: unknown) => {
    if (typeof m !== 'string') return;
    const trimmed = m.trim();
    if (trimmed && !models.includes(trimmed)) models.push(trimmed);
  };

  const explicit = env.LEAF_MODELS?.trim();
  if (explicit) {
    for (const part of explicit.split(',')) add(part);
  }
  add(env.LEAF_DEFAULT_MODEL);

  const mapRaw = env.LEAF_MODEL_MAP_JSON?.trim();
  if (mapRaw) {
    try {
      const parsed = JSON.parse(mapRaw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          add(k);
          add(v);
        }
      }
    } catch {
      // ignore malformed LEAF_MODEL_MAP_JSON
    }
  }

  return models.sort();
}

export function resolveGatewayHost(
  overrideHost: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const candidate = overrideHost !== undefined ? overrideHost.trim() : env.LEAF_GATEWAY_HOST?.trim();
  // URL brackets are not part of the IPv6 literal passed to server.listen().
  if (candidate?.startsWith('[') && candidate.endsWith(']') && isIPv6(candidate.slice(1, -1))) {
    return candidate.slice(1, -1);
  }
  return candidate || DEFAULT_GATEWAY_HOST;
}

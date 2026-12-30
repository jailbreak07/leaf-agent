// Shared constants, contracts, and lightweight payload sanitizers for remote node pairing.

export const REMOTE_NODE_IDENTITY_FILENAME = 'remote-node-identity.json';
export const REMOTE_NODE_IDENTITY_SCHEMA_VERSION = 1 as const;
export const DEFAULT_PAIRING_TIMEOUT_MS = 15_000;
export const MAX_REMOTE_IDENTITY_FILE_BYTES = 32_768;

const MAX_DEVICE_LABEL_LEN = 128;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;

export interface ControlPlaneEndpoints {
  baseUrl: string;
  wsUrl: string;
}

export interface PersistedRemoteNodeIdentity {
  schemaVersion: 1;
  nodeId: string;
  credentialId: string;
  keyAlg: 'ed25519';
  publicKeyPem: string;
  privateKeyPem: string;
  baseUrl: string;
  wsUrl: string;
  pairedAt: number;
  deviceLabel?: string;
}

export interface PairRemoteNodeOptions {
  url: string;
  code: string;
  nodeId?: string;
  explicitNodeId?: boolean;
  deviceLabel?: string;
  dataDir?: string;
  identityPath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  os?: string;
  arch?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

export interface PairRemoteNodeResult {
  identity: PersistedRemoteNodeIdentity;
  identityPath: string;
}

export interface CreateNodePairingCodeOptions {
  url: string;
  deviceLabel?: string;
  ttlMs?: number;
  authToken?: string;
  passphrase?: string;
  localDataDir?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface CreateNodePairingCodeResult {
  pairId: string;
  code: string;
  createdAt: number;
  expiresAt: number;
  deviceLabel: string | null;
  baseUrl: string;
  wsUrl: string;
  pairCommand: string | null;
  loopbackOnly?: boolean;
  lanAddresses?: string[];
  warning?: string;
}

export interface LoadRemoteNodeIdentityOptions {
  dataDir?: string;
  identityPath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export function sanitizeDeviceLabel(raw?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(CONTROL_CHARS_RE, '').trim().slice(0, MAX_DEVICE_LABEL_LEN);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function parseJsonObjectSafe(raw: string): Record<string, unknown> | null {
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // non-JSON response body
  }
  return null;
}

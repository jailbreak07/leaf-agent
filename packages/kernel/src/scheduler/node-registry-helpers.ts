// Validation, normalization, record mapping, and node selection helpers for NodeRegistry.

import path from 'node:path';
import { canonicalizeExistingRootPrefix, findSecretViolation } from '../../../platform/src/index.ts';
import type {
  ActiveWorktreeLeaseToken, NodePlacement, NodeRecord, NodeRuntimeCapability, NodeRuntimeHealth,
  NodeStatus, NodeTransportMode, WorktreeLeaseRecord,
  WorktreeLeaseStatus,
} from '../protocol/node-types.ts';

export const MAX_CAPABILITY_MANIFEST_BYTES = 64 * 1024;

export interface NodeDbRow {
  node_id: string;
  os: string;
  arch: string;
  status: NodeStatus;
  runtimes_json: string;
  placement?: NodePlacement;
  capabilities_json?: string;
  transport_mode?: NodeTransportMode;
  owner_conn_id?: string | null;
  capability_manifest_json?: string | null;
  manifest_rev?: number;
  drain_reason?: string | null;
  app_version?: string | null;
  node_sha?: string | null;
  connected_at: number | null;
  last_heartbeat_at: number;
  updated_at: number;
}

export interface WorktreeLeaseDbRow {
  lease_id: string;
  node_id: string;
  actor_id: string;
  turn_id: string | null;
  worktree_path: string;
  branch: string | null;
  lease_epoch: number;
  status: WorktreeLeaseStatus;
  acquired_at: number;
  heartbeat_at: number;
  expires_at: number;
  released_at: number | null;
}

export const VALID_NODE_STATUS = new Set<NodeStatus>(['online', 'draining', 'offline']);
export const VALID_RUNTIME_HEALTH = new Set<NodeRuntimeHealth>(['healthy', 'degraded', 'unavailable']);
export const VALID_LEASE_STATUS = new Set<WorktreeLeaseStatus>(['active', 'waiting_node', 'released', 'expired']);
export const VALID_NODE_PLACEMENT = new Set<NodePlacement>(['server', 'desktop']);
export const VALID_TRANSPORT_MODE = new Set<NodeTransportMode>(['local-fs', 'remote-cas']);

// Aligned with A1 wire protocol hygiene (packages/node/src/protocol.ts): zero multi-account / proxy / quota fields.
const FORBIDDEN_CONTROL_PLANE_KEYS = new Set([
  'hostid', 'host_id', 'accountid', 'account_id', 'accountslotid', 'account_slot_id',
  'accountslot', 'account_slot', 'slotid', 'slot_id', 'proxyport', 'proxy_port',
  'clusternodes', 'cluster_nodes', 'ratelimit', 'rate_limit',
  'quota', 'quotas', 'quotalimit', 'quota_limit', 'quotaremaining', 'quota_remaining', 'quotaused', 'quota_used',
]);

export function badRequest(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'BAD_REQUEST';
  return err;
}

export function forbiddenField(key: string, pathLabel: string): Error & { code: string } {
  const err = new Error(`Forbidden control-plane field "${key}" at ${pathLabel}`) as Error & { code: string };
  err.code = 'FORBIDDEN_FIELD';
  return err;
}

export function secretViolationError(message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'SECRET_VIOLATION';
  return err;
}

export function assertNoForbiddenControlPlaneFields(value: unknown, pathLabel = 'request'): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertNoForbiddenControlPlaneFields(value[i], `${pathLabel}[${i}]`);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_CONTROL_PLANE_KEYS.has(k.toLowerCase())) throw forbiddenField(k, pathLabel);
    assertNoForbiddenControlPlaneFields(v, `${pathLabel}.${k}`);
  }
}

export function assertNoSecretMaterial(value: unknown, pathLabel: string): void {
  const hit = findSecretViolation(value, pathLabel);
  if (hit) throw secretViolationError(hit);
}

export function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw badRequest(`${field} must be a non-empty string`);
  return value.trim();
}

export function optionalTrimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_PATH_RE = /^\\\\/;

export function normalizeWorktreePath(raw: unknown, opts?: { remote?: boolean }): string {
  const trimmed = requireNonEmpty(raw, 'worktreePath');
  if (trimmed.includes('\0')) throw badRequest('worktreePath must not contain null bytes');

  // Windows drive (`C:\...`, `C:/...`) and UNC (`\\server\share\...`) paths:
  // always normalize with path.win32 regardless of opts.remote (never host path.resolve on Linux).
  if (WINDOWS_DRIVE_PATH_RE.test(trimmed) || WINDOWS_UNC_PATH_RE.test(trimmed)) {
    let normalized = path.win32.normalize(!opts?.remote && process.platform === 'win32'
      ? canonicalizeExistingRootPrefix(trimmed) : trimmed);
    if (WINDOWS_DRIVE_PATH_RE.test(normalized)) {
      normalized = normalized[0]!.toUpperCase() + normalized.slice(1);
      if (normalized.length > 3 && normalized.endsWith('\\')) {
        normalized = normalized.replace(/\\+$/, '');
      }
      return normalized;
    }
    if (normalized.length > 2 && normalized.endsWith('\\')) {
      normalized = normalized.replace(/\\+$/, '');
      if (normalized.length < 2) normalized = '\\\\';
    }
    return normalized;
  }

  // Home-relative (`~` / `~/...`) paths: never allow `..` to consume or escape `~`.
  if (trimmed === '~') return '~';
  if (trimmed.startsWith('~/')) {
    const normRest = path.posix.normalize(trimmed.slice(2));
    if (normRest === '..' || normRest.startsWith('../')) {
      throw badRequest('worktreePath must not escape home directory (~)');
    }
    if (normRest === '.' || normRest === '') return '~';
    const cleanRest = normRest.replace(/\/+$/, '');
    return cleanRest.length > 0 ? `~/${cleanRest}` : '~';
  }

  // Remote names can refer to a different filesystem. Only resolve host paths.
  if (trimmed.startsWith('/')) {
    if (!opts?.remote && process.platform !== 'win32') return canonicalizeExistingRootPrefix(trimmed);
    const normalized = path.posix.normalize(trimmed);
    if (normalized.length > 1 && normalized.endsWith('/')) {
      return normalized.replace(/\/+$/, '') || '/';
    }
    return normalized;
  }

  // Relative paths: reject escaping leading `..` traversal cleanly
  const posixRelative = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  if (posixRelative === '..' || posixRelative.startsWith('../')) {
    throw badRequest('worktreePath must not contain escaping relative traversal (..)');
  }
  if (opts?.remote === true) {
    if (posixRelative.length > 1 && posixRelative.endsWith('/')) {
      return posixRelative.replace(/\/+$/, '');
    }
    return posixRelative;
  }

  return canonicalizeExistingRootPrefix(trimmed);
}

export function validateOptionalLeaseEpoch(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw badRequest('leaseEpoch must be an integer >= 1');
  }
  return raw;
}

export function normalizeNodeStatus(raw: unknown, fallback: NodeStatus = 'online'): NodeStatus {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !VALID_NODE_STATUS.has(raw as NodeStatus)) throw badRequest(`Invalid node status: ${String(raw)}`);
  return raw as NodeStatus;
}

export function normalizePlacement(raw: unknown, fallback: NodePlacement = 'server'): NodePlacement {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !VALID_NODE_PLACEMENT.has(raw as NodePlacement)) {
    throw badRequest(`Invalid node placement: ${String(raw)}`);
  }
  return raw as NodePlacement;
}

export function normalizeTransportMode(raw: unknown, fallback: NodeTransportMode = 'local-fs'): NodeTransportMode {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !VALID_TRANSPORT_MODE.has(raw as NodeTransportMode)) {
    throw badRequest(`Invalid node transportMode: ${String(raw)}`);
  }
  return raw as NodeTransportMode;
}

export function normalizeStringList(raw: unknown, field: string): string[] {
  if (!Array.isArray(raw)) throw badRequest(`${field} must be an array`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const val = requireNonEmpty(raw[i], `${field}[${i}]`);
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

export function normalizeCapabilities(raw: unknown): string[] {
  const caps = normalizeStringList(raw, 'capabilities');
  assertNoSecretMaterial(caps, 'capabilities');
  return caps;
}

export function normalizeManifestRev(raw: unknown, fallback = 0): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw badRequest('manifestRev must be a non-negative integer');
  }
  return raw;
}

export function normalizeDrainReason(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw badRequest('drainReason must be a string or null');
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > 256) throw badRequest('drainReason exceeds max length (256)');
  if (/[\0\r\n]/.test(trimmed)) throw badRequest('drainReason contains invalid control characters');
  assertNoSecretMaterial(trimmed, 'drainReason');
  return trimmed;
}

export function normalizeCapabilityManifest(
  raw: unknown,
): { json: string | null; value: Record<string, unknown> | null } {
  if (raw === null) return { json: null, value: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw badRequest('capabilityManifest must be a JSON object or null');
  }
  const json = JSON.stringify(raw);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > MAX_CAPABILITY_MANIFEST_BYTES) {
    throw badRequest(`capabilityManifest exceeds maximum size (${bytes} > ${MAX_CAPABILITY_MANIFEST_BYTES} bytes)`);
  }
  assertNoForbiddenControlPlaneFields(raw, 'capabilityManifest');
  assertNoSecretMaterial(raw, 'capabilityManifest');
  return { json, value: raw as Record<string, unknown> };
}

export function normalizeRuntimes(raw: unknown): NodeRuntimeCapability[] {
  if (!Array.isArray(raw)) throw badRequest('runtimes must be an array');
  const seenAgentTypes = new Set<string>();
  return raw.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw badRequest('Each runtime capability must be an object');
    assertNoForbiddenControlPlaneFields(item, `runtimes[${idx}]`);
    assertNoSecretMaterial(item, `runtimes[${idx}]`);
    const r = item as Record<string, unknown>;
    const agentType = requireNonEmpty(r.agentType, 'runtime.agentType');
    if (seenAgentTypes.has(agentType)) throw badRequest(`Duplicate runtime.agentType: ${agentType}`);
    seenAgentTypes.add(agentType);
    const max = r.maxConcurrency;
    const avail = r.availableConcurrency;
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 0) throw badRequest('runtime.maxConcurrency must be a non-negative integer');
    if (typeof avail !== 'number' || !Number.isInteger(avail) || avail < 0 || avail > max) {
      throw badRequest('runtime.availableConcurrency must be an integer in [0, maxConcurrency]');
    }
    if (typeof r.health !== 'string' || !VALID_RUNTIME_HEALTH.has(r.health as NodeRuntimeHealth)) {
      throw badRequest(`Invalid runtime.health: ${String(r.health)}`);
    }
    const capability: NodeRuntimeCapability = {
      agentType,
      maxConcurrency: max,
      availableConcurrency: avail,
      health: r.health as NodeRuntimeHealth,
    };
    if (r.models !== undefined) capability.models = normalizeStringList(r.models, `runtimes[${idx}].models`);
    if (r.sandboxModes !== undefined) capability.sandboxModes = normalizeStringList(r.sandboxModes, `runtimes[${idx}].sandboxModes`);
    if (r.driverVersion !== undefined) capability.driverVersion = requireNonEmpty(r.driverVersion, `runtimes[${idx}].driverVersion`);
    return capability;
  });
}

function parseRuntimesJson(raw: string): NodeRuntimeCapability[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? normalizeRuntimes(parsed) : [];
  } catch {
    return [];
  }
}

function parseCapabilitiesJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

function parseCapabilityManifestJson(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function toNodeRecord(r: NodeDbRow | undefined): NodeRecord {
  if (!r) throw new Error('Missing NodeDbRow after write');
  const placement: NodePlacement = r.placement && VALID_NODE_PLACEMENT.has(r.placement) ? r.placement : 'server';
  const transportMode: NodeTransportMode =
    r.transport_mode && VALID_TRANSPORT_MODE.has(r.transport_mode) ? r.transport_mode : 'local-fs';
  return {
    nodeId: r.node_id,
    os: r.os,
    arch: r.arch,
    status: r.status,
    runtimes: parseRuntimesJson(r.runtimes_json),
    placement,
    capabilities: parseCapabilitiesJson(r.capabilities_json),
    transportMode,
    ownerConnId: r.owner_conn_id ?? null,
    capabilityManifest: parseCapabilityManifestJson(r.capability_manifest_json),
    manifestRev: Number(r.manifest_rev ?? 0),
    drainReason: r.drain_reason ?? null,
    appVersion: r.app_version ?? null,
    nodeSha: r.node_sha ?? null,
    connectedAt: r.connected_at === null ? null : Number(r.connected_at),
    lastHeartbeatAt: Number(r.last_heartbeat_at),
    updatedAt: Number(r.updated_at),
  };
}

export function toLeaseRecord(r: WorktreeLeaseDbRow | undefined): WorktreeLeaseRecord {
  if (!r) throw new Error('Missing WorktreeLeaseDbRow after write');
  return {
    leaseId: r.lease_id,
    nodeId: r.node_id,
    actorId: r.actor_id,
    turnId: r.turn_id,
    worktreePath: r.worktree_path,
    branch: r.branch,
    leaseEpoch: Number(r.lease_epoch),
    status: r.status,
    acquiredAt: Number(r.acquired_at),
    heartbeatAt: Number(r.heartbeat_at),
    expiresAt: Number(r.expires_at),
    releasedAt: r.released_at === null ? null : Number(r.released_at),
  };
}

export interface ParsedReconcileInput {
  mode: 'leases' | 'turn_ids';
  entries: Array<{ turnId: string; leaseEpoch?: number; state?: 'running' | 'completing' }>;
}

export function parseReconcileReported(
  reported:
    | readonly string[]
    | readonly ActiveWorktreeLeaseToken[]
    | { activeLeases?: readonly ActiveWorktreeLeaseToken[]; activeTurnIds?: readonly string[] },
): ParsedReconcileInput {
  let rawLeases: readonly unknown[] | undefined;
  let rawTurnIds: readonly unknown[] | undefined;

  if (Array.isArray(reported)) {
    assertNoForbiddenControlPlaneFields(reported, 'reconcile');
    if (reported.length === 0) return { mode: 'turn_ids', entries: [] };
    if (typeof reported[0] === 'string') rawTurnIds = reported;
    else rawLeases = reported;
  } else if (reported && typeof reported === 'object') {
    assertNoForbiddenControlPlaneFields(reported, 'reconcile');
    const obj = reported as { activeLeases?: unknown; activeTurnIds?: unknown };
    if (obj.activeLeases !== undefined) {
      if (!Array.isArray(obj.activeLeases)) throw badRequest('activeLeases must be an array');
      rawLeases = obj.activeLeases;
    } else if (obj.activeTurnIds !== undefined) {
      if (!Array.isArray(obj.activeTurnIds)) throw badRequest('activeTurnIds must be an array');
      rawTurnIds = obj.activeTurnIds;
    } else {
      throw badRequest('worktree_lease.reconcile_node requires activeLeases or activeTurnIds');
    }
  } else {
    throw badRequest('activeLeases or activeTurnIds must be provided');
  }

  if (rawLeases !== undefined) {
    const entries: Array<{ turnId: string; leaseEpoch: number; state?: 'running' | 'completing' }> = [];
    const seen = new Map<string, number>();
    for (let i = 0; i < rawLeases.length; i += 1) {
      const item = rawLeases[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw badRequest(`activeLeases[${i}] must be an object`);
      }
      assertNoForbiddenControlPlaneFields(item, `activeLeases[${i}]`);
      const rec = item as Record<string, unknown>;
      const turnId = requireNonEmpty(rec.turnId, `activeLeases[${i}].turnId`);
      const leaseEpoch = validateOptionalLeaseEpoch(rec.leaseEpoch);
      if (leaseEpoch === undefined) throw badRequest(`activeLeases[${i}].leaseEpoch must be an integer >= 1`);
      let state: 'running' | 'completing' | undefined;
      if (rec.state !== undefined) {
        if (rec.state !== 'running' && rec.state !== 'completing') {
          throw badRequest(`activeLeases[${i}].state must be "running" or "completing"`);
        }
        state = rec.state;
      }
      const prevEpoch = seen.get(turnId);
      if (prevEpoch !== undefined) {
        if (prevEpoch !== leaseEpoch) throw badRequest(`Duplicate activeLeases entry for turnId "${turnId}" with conflicting leaseEpoch`);
        continue;
      }
      seen.set(turnId, leaseEpoch);
      entries.push({ turnId, leaseEpoch, ...(state !== undefined ? { state } : {}) });
    }
    return { mode: 'leases', entries };
  }

  const entries: Array<{ turnId: string }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < (rawTurnIds ?? []).length; i += 1) {
    const rawTurnId = rawTurnIds![i];
    if (typeof rawTurnId !== 'string') throw badRequest(`activeTurnIds[${i}] must be a string`);
    const trimmed = optionalTrimmed(rawTurnId);
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      entries.push({ turnId: trimmed });
    }
  }
  return { mode: 'turn_ids', entries };
}

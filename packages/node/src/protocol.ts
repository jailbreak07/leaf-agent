// Execution Node <-> Control Plane wire protocol (Route A Milestone A1).
// Enforces 1 host = 1 node (`nodeId`, zero `hostId`), zero account/quota/proxy fields,
// monotonic `(turnId, leaseEpoch)` tokens, actionScope ceiling, and Phase 2 telemetry/traceparent hooks.

import { findSecretViolation, type PolicyEffortLevel } from '../../platform/src/index.ts';
import { ActionScopeError, validateActionScopeText } from './action-scope.ts';

export const PROTOCOL_VERSION = 1 as const;
// v1 has no busy outcome. Cancel only the assignment, leaving the inbox queued.
export const TURN_BUSY_REASON = 'turn_busy';
export const TURN_BUSY_FEATURE = 'turn-busy:v1';
export const GIT_SYNC_FEATURE = 'git-sync:v1' as const;
export const MAX_CAPABILITY_MANIFEST_BYTES = 64 * 1024;
export const MAX_TOTAL_BUFFERED_CHUNK_BYTES = 256 * 1024 * 1024;
export const MAX_CONCURRENT_CHUNK_TRANSFERS = 4;
export const CHUNK_TRANSFER_TTL_MS = 30 * 60_000;
export const DELIVERABLE_LEGACY_SINGLE_BLOB_BYTES = 32 * 1024 * 1024;
export const DELIVERABLE_CHUNK_BYTES = 8 * 1024 * 1024;
export const DELIVERABLE_MAX_FILE_BYTES = 256 * 1024 * 1024;
export const DELIVERABLE_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
export const DELIVERABLE_MAX_CHUNKS = 64;
export const MAX_TURN_PROGRESS_EVENTS = 128;
// Up to one workspace scan of changes plus deletions of the input files.
export const REMOTE_CAS_MAX_WORKSPACE_ARTIFACTS = 8192 + 256;
export type RuntimeHealth = 'healthy' | 'degraded' | 'unavailable';
export type NodeStatus = 'online' | 'draining' | 'offline';
export type NodePlacement = 'server' | 'desktop';
export type NodeTransportMode = 'local-fs' | 'remote-cas';
export type TurnSandboxMode = 'read_only' | 'workspace_write' | 'full_access';
export type TurnEffort = PolicyEffortLevel;

export interface RuntimeCapability {
  agentType: string; maxConcurrency: number; availableConcurrency: number; health: RuntimeHealth;
  models?: readonly string[]; sandboxModes?: readonly string[]; driverVersion?: string;
}
export type NodeRuntimeCapability = RuntimeCapability;
export interface ActiveLeaseToken { turnId: string; leaseEpoch: number; state?: 'running' | 'completing'; }
export interface LeaseReconcileDirective {
  turnId: string; leaseEpoch: number; action: 'continue' | 'cancel_stale'; reason?: string;
}
export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  /** Last observed window occupancy, independent of cumulative billing counters. */
  contextTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  inputTokensIncludesCache?: boolean;
  costUsd?: number;
}

// CAS documents and wire telemetry cross the same trust boundary. Copy only
// recognized numeric fields, never arbitrary provider metadata.
export function readTurnUsage(raw: unknown): TurnUsage | undefined {
  if (!isObj(raw)) return;
  const usage: TurnUsage = { inputTokens: 0, outputTokens: 0 };
  let found = false;
  for (const key of ['inputTokens', 'outputTokens', 'contextTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return;
    usage[key] = value;
    found = true;
  }
  if (typeof raw.inputTokensIncludesCache === 'boolean') usage.inputTokensIncludesCache = raw.inputTokensIncludesCache;
  if (raw.costUsd !== undefined) {
    if (typeof raw.costUsd !== 'number' || !Number.isFinite(raw.costUsd) ||
        raw.costUsd < 0 || raw.costUsd > Number.MAX_SAFE_INTEGER / 100) return;
    usage.costUsd = raw.costUsd;
    found = true;
  }
  return found ? usage : undefined;
}

export interface TurnTelemetry {
  usage?: TurnUsage;
  contextWindowTokens?: number;
  model?: string;
  durationMs?: number;
  queueMs?: number; ttftMs?: number; toolMs?: number; exitAttribution?: string;
}
interface TurnBase { turnId: string; leaseEpoch: number; ts: number; }
interface TurnMeta { traceparent?: string; telemetry?: TurnTelemetry; }

export interface NodeHelloFrame {
  type: 'node.hello'; protocolVersion: number; nodeId: string; os: string; arch: string;
  /** A superseded client may rejoin only after the current owner disconnects. */
  onlyIfVacant?: boolean;
  runtimes: RuntimeCapability[]; activeLeases: ActiveLeaseToken[]; status?: NodeStatus;
  placement?: NodePlacement; capabilities?: readonly string[]; transportMode?: NodeTransportMode;
  manifestRev?: number; capabilityManifest?: Record<string, unknown>;
  features?: readonly string[]; appVersion?: string; nodeSha?: string; ts: number;
}
export interface ControlHelloAckFrame {
  type: 'control.hello_ack'; protocolVersion: number; nodeId: string; sessionId: string;
  heartbeatIntervalMs: number; graceDisconnectMs: number; reconciledLeases: LeaseReconcileDirective[];
  features?: readonly string[]; appVersion?: string; nodeSha?: string; ts: number;
}
export interface NodeHeartbeatFrame {
  type: 'node.heartbeat'; nodeId: string; runtimes: RuntimeCapability[]; activeLeases: ActiveLeaseToken[];
  status?: NodeStatus; drainReason?: string;
  capabilities?: readonly string[]; manifestRev?: number; capabilityManifest?: Record<string, unknown>;
  features?: readonly string[];
  ts: number;
}
export interface ControlHeartbeatAckFrame { type: 'control.heartbeat_ack'; nodeId: string; ts: number; }
export const WORKSPACE_GENERATED_DIRS: ReadonlySet<string> = new Set([
  '.leaf-worktrees', 'dist', 'dist-ssr', 'build', 'out', 'target', '.cache', 'vendor',
  '.build', 'deriveddata', 'pods', '.swiftpm',
  '.venv', 'venv', '__pycache__', '.pytest_cache',
  'coverage', '.nyc_output', '.next', '.nuxt', '.turbo', '.svelte-kit', '.vite',
]);

// Both sides must scan the same trees or a rebuild looks like a new host file.
export function ignoreWorkspaceEntry(name: string, directory: boolean): boolean {
  return /^(?:\.git|\.hg|\.svn|node_modules)$/i.test(name) || (directory && WORKSPACE_GENERATED_DIRS.has(name.toLowerCase()));
}

export interface WorkspaceTruncation {
  truncated: boolean;
  /** Lower bound when the directory entry scan limit is reached. */
  omittedFiles: number;
  reason?: string;
  includedFiles: number;
  includedBytes: number;
}
export interface GitSyncUntrackedFile {
  path: string;
  sha256: string;
  executable?: boolean;
}
export interface GitSyncManifest {
  mode: 'bundle';
  baseCommit: string;
  /** Relative directory that was requested inside the repository root. */
  workspaceSubdir?: string;
  /** Safe opaque SHA-256 repository key derived from host gitCommonDir (never raw host path). */
  repoKey?: string;
  /** Host Git conversion policy for checkout and byte-exact writeback. Absent means LF. */
  checkoutEol?: 'autocrlf' | 'input' | 'crlf';
  shallow?: boolean;
  incremental?: boolean;
  parentCommit?: string;
  bundleSha256?: string;
  /** Ordered CAS blob SHA-256 chunks concatenating to the Git bundle when exceeding the single-blob limit. */
  bundleChunks?: string[];
  /** Total byte length of the reassembled Git bundle when chunked. */
  bundleBytes?: number;
  patchSha256?: string;
  untrackedFiles?: GitSyncUntrackedFile[];
}
export interface GitSyncOutputMeta {
  baseCommit: string;
  syncedCommit: string;
  headCommit?: string;
}

// For chunked inputs the whole-file digest identifies the revision. Only the chunks are stored.
export function deliverableInputBlobRefs(file: { sha256?: unknown; chunks?: unknown }): string[] | null {
  if (typeof file?.sha256 !== 'string' || !SHA256_RE.test(file.sha256)) return null;
  const { chunks } = file;
  if (chunks === undefined) return [file.sha256];
  return Array.isArray(chunks) && chunks.length > 0 && chunks.length <= DELIVERABLE_MAX_CHUNKS &&
    chunks.every(sha => typeof sha === 'string' && SHA256_RE.test(sha)) ? chunks : null;
}

export interface RemoteDeliverableArtifact {
  baseSha256?: string;
  path: string;
  sha256: string;
  sizeBytes: number;
  /** Ordered CAS blob SHA-256 chunks concatenating to the deliverable when exceeding the single-blob limit. */
  chunks?: string[];
}
export interface TurnAssignFrame extends TurnBase, TurnMeta {
  type: 'turn.assign'; agentType: string; actionScope: string;
  model?: string; sandboxMode?: TurnSandboxMode; requiredCapabilities?: readonly string[];
  actorId?: string; issueId?: string; sessionId?: string; worktreeLeaseId?: string; worktreePath?: string; branch?: string;
  blobRefs?: readonly string[]; inputManifestSha256?: string;
  workspaceTruncation?: WorkspaceTruncation;
  timeoutMs?: number; goals?: boolean; effort?: TurnEffort; subagents?: boolean;
}
export interface TurnAckFrame extends TurnBase { type: 'turn.ack'; accepted: boolean; reason?: string; }
export type RemoteTraceEventKind = 'thinking' | 'token' | 'tool_start' | 'tool_stdout' | 'tool_end';
export interface RemoteTraceEvent {
  kind: RemoteTraceEventKind;
  ts: number;
  text?: string;
  toolName?: string;
  callId?: string;
  detail?: string;
  summary?: string;
  cwd?: string;
  exitCode?: number;
  isError?: boolean;
}
export interface TurnProgressFrame extends TurnBase, TurnMeta {
  type: 'turn.progress'; status: 'running' | 'streaming'; summary?: string;
  events?: readonly RemoteTraceEvent[];
}
export interface TurnCompleteFrame extends TurnBase, TurnMeta {
  type: 'turn.complete'; outcome: 'ok' | 'error' | 'cancelled'; outputSha256?: string; sessionId?: string; error?: string;
}
export interface TurnCompleteAckFrame extends TurnBase {
  type: 'turn.complete_ack';
  accepted?: boolean;
  reason?: string;
}
export interface TurnCancelFrame extends TurnBase { type: 'turn.cancel'; reason: string; }
export interface WorkspaceCleanupFrame {
  type: 'workspace.cleanup';
  actorId: string;
  issueId?: string;
  reason?: string;
  ts: number;
}
export interface ProtocolErrorFrame { type: 'protocol.error'; code: string; message: string; ts: number; }

export type NodeProtocolFrame =
  | NodeHelloFrame | ControlHelloAckFrame | NodeHeartbeatFrame | ControlHeartbeatAckFrame
  | TurnAssignFrame | TurnAckFrame | TurnProgressFrame | TurnCompleteFrame
  | TurnCompleteAckFrame | TurnCancelFrame | WorkspaceCleanupFrame
  | ProtocolErrorFrame;

export type ProtocolErrorCode =
  | 'INVALID_JSON' | 'INVALID_FRAME' | 'FORBIDDEN_FIELD' | 'SECRET_VIOLATION' | 'MANIFEST_TOO_LARGE'
  | 'INVALID_ACTION_SCOPE' | 'INVALID_RUNTIME' | 'INVALID_LEASE_TOKEN' | 'INVALID_TRACEPARENT'
  | 'INVALID_TELEMETRY' | 'UNSUPPORTED_VERSION';

export class ProtocolValidationError extends Error {
  readonly code: ProtocolErrorCode;
  constructor(code: ProtocolErrorCode, message: string) {
    super(message);
    this.name = 'ProtocolValidationError';
    this.code = code;
  }
}

const FORBIDDEN_KEYS = new Set([
  'hostid', 'host_id', 'accountid', 'account_id', 'accountslotid', 'account_slot_id',
  'accountslot', 'account_slot', 'slotid', 'slot_id', 'proxyport', 'proxy_port', 'proxyurl', 'proxy_url',
  'clusternodes', 'cluster_nodes', 'ratelimit', 'rate_limit',
  'quota', 'quotas', 'quotalimit', 'quota_limit', 'quotaremaining', 'quota_remaining', 'quotaused', 'quota_used',
]);
const VALID_HEALTH = new Set(['healthy', 'degraded', 'unavailable']);
const VALID_NODE_STATUS = new Set<NodeStatus>(['online', 'draining', 'offline']);
const VALID_NODE_PLACEMENT = new Set<NodePlacement>(['server', 'desktop']);
const VALID_TRANSPORT_MODE = new Set<NodeTransportMode>(['local-fs', 'remote-cas']);
const VALID_SANDBOX_MODE = new Set<TurnSandboxMode>(['read_only', 'workspace_write', 'full_access']);
const VALID_TURN_EFFORT = new Set<TurnEffort>([
  'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent',
]);
const VALID_REMOTE_TRACE_EVENT_KIND = new Set<RemoteTraceEventKind>([
  'thinking', 'token', 'tool_start', 'tool_stdout', 'tool_end',
]);
const TELEMETRY_KEYS = ['queueMs', 'ttftMs', 'toolMs'] as const;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
function fail(code: ProtocolErrorCode, msg: string): never { throw new ProtocolValidationError(code, msg); }

export function isValidTraceparent(value: string): boolean {
  const m = TRACEPARENT_RE.exec(value);
  return m !== null && m[1] !== '0'.repeat(32) && m[2] !== '0'.repeat(16);
}

export function assertProtocolHygiene(value: unknown, pathLabel = 'frame'): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) assertProtocolHygiene(value[i], `${pathLabel}[${i}]`);
    return;
  }
  if (!isObj(value)) return;
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k.toLowerCase())) fail('FORBIDDEN_FIELD', `Forbidden protocol field "${k}" at ${pathLabel}`);
    assertProtocolHygiene(v, `${pathLabel}.${k}`);
  }
}

const reqStr = (v: unknown, f: string, code: ProtocolErrorCode = 'INVALID_FRAME'): string =>
  typeof v === 'string' && v.trim().length > 0 ? v : fail(code, `Invalid "${f}"`);
const reqPosInt = (v: unknown, f: string): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 1 ? v : fail('INVALID_FRAME', `Invalid "${f}"`);
const reqNonNegInt = (v: unknown, f: string): number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : fail('INVALID_FRAME', `Invalid "${f}"`);
const reqNonNeg = (v: unknown, f: string, code: ProtocolErrorCode = 'INVALID_FRAME'): number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fail(code, `Invalid "${f}"`);
const reqVer = (v: unknown): number => {
  const ver = reqPosInt(v, 'protocolVersion');
  return ver === PROTOCOL_VERSION ? ver : fail('UNSUPPORTED_VERSION', `Unsupported version ${ver}`);
};
const parseArr = <T>(raw: unknown, f: string, code: ProtocolErrorCode, fn: (v: unknown) => T): T[] =>
  Array.isArray(raw) ? raw.map(fn) : fail(code, `${f} must be an array`);

function parseCapabilityManifest(raw: unknown, field: string): Record<string, unknown> {
  if (!isObj(raw)) fail('INVALID_FRAME', `${field} must be a JSON object`);
  const bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  if (bytes > MAX_CAPABILITY_MANIFEST_BYTES) {
    fail('MANIFEST_TOO_LARGE', `${field} exceeds maximum size (${bytes} > ${MAX_CAPABILITY_MANIFEST_BYTES} bytes)`);
  }
  return raw;
}

function parseRuntime(raw: unknown): RuntimeCapability {
  if (!isObj(raw)) fail('INVALID_RUNTIME', 'Runtime must be an object');
  assertProtocolHygiene(raw, 'runtime');
  const agentType = reqStr(raw.agentType, 'runtime.agentType');
  const max = raw.maxConcurrency;
  const avail = raw.availableConcurrency;
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 0) fail('INVALID_RUNTIME', 'maxConcurrency invalid');
  if (typeof avail !== 'number' || !Number.isInteger(avail) || avail < 0 || avail > max) {
    fail('INVALID_RUNTIME', 'availableConcurrency out of range');
  }
  if (typeof raw.health !== 'string' || !VALID_HEALTH.has(raw.health)) fail('INVALID_RUNTIME', 'health invalid');
  const out: RuntimeCapability = { agentType, maxConcurrency: max, availableConcurrency: avail, health: raw.health as RuntimeHealth };
  if (raw.models !== undefined) {
    out.models = parseArr(raw.models, 'runtime.models', 'INVALID_RUNTIME', (m) => reqStr(m, 'runtime.model', 'INVALID_RUNTIME'));
  }
  if (raw.sandboxModes !== undefined) {
    out.sandboxModes = parseArr(raw.sandboxModes, 'runtime.sandboxModes', 'INVALID_RUNTIME', (m) => reqStr(m, 'runtime.sandboxMode', 'INVALID_RUNTIME'));
  }
  if (raw.driverVersion !== undefined) {
    out.driverVersion = reqStr(raw.driverVersion, 'runtime.driverVersion', 'INVALID_RUNTIME');
  }
  return out;
}

function parseLeaseToken(raw: unknown): ActiveLeaseToken {
  if (!isObj(raw)) fail('INVALID_LEASE_TOKEN', 'Active lease token must be an object');
  const turnId = reqStr(raw.turnId, 'activeLease.turnId');
  const leaseEpoch = reqPosInt(raw.leaseEpoch, 'activeLease.leaseEpoch');
  if (raw.state !== undefined && raw.state !== 'running' && raw.state !== 'completing') {
    fail('INVALID_LEASE_TOKEN', 'activeLease.state invalid');
  }
  const token: ActiveLeaseToken = { turnId, leaseEpoch };
  if (raw.state !== undefined) token.state = raw.state;
  return token;
}

function parseTelemetry(raw: unknown): TurnTelemetry {
  if (!isObj(raw)) fail('INVALID_TELEMETRY', 'telemetry must be an object');
  assertProtocolHygiene(raw, 'telemetry');
  const out: TurnTelemetry = {};
  for (const k of TELEMETRY_KEYS) if (raw[k] !== undefined) out[k] = reqNonNeg(raw[k], `telemetry.${k}`, 'INVALID_TELEMETRY');
  if (raw.usage !== undefined) {
    out.usage = readTurnUsage(raw.usage);
    if (!out.usage) fail('INVALID_TELEMETRY', 'invalid turn usage');
  }
  if (raw.contextWindowTokens !== undefined) {
    out.contextWindowTokens = reqPosInt(raw.contextWindowTokens, 'telemetry.contextWindowTokens');
  }
  if (raw.model !== undefined) out.model = reqStr(raw.model, 'telemetry.model', 'INVALID_TELEMETRY');
  if (raw.durationMs !== undefined) out.durationMs = reqNonNeg(raw.durationMs, 'telemetry.durationMs', 'INVALID_TELEMETRY');
  if (raw.exitAttribution !== undefined) out.exitAttribution = reqStr(raw.exitAttribution, 'telemetry.exitAttribution', 'INVALID_TELEMETRY');
  return out;
}

function parseRemoteTraceEvent(raw: unknown): RemoteTraceEvent {
  if (!isObj(raw)) fail('INVALID_FRAME', 'turn.progress event must be an object');
  if (typeof raw.kind !== 'string' || !VALID_REMOTE_TRACE_EVENT_KIND.has(raw.kind as RemoteTraceEventKind)) {
    fail('INVALID_FRAME', 'turn.progress event kind invalid');
  }
  const ev: RemoteTraceEvent = {
    kind: raw.kind as RemoteTraceEventKind,
    ts: reqNonNeg(raw.ts, 'events[].ts'),
  };
  if (raw.text !== undefined) {
    if (typeof raw.text !== 'string' || raw.text.length > 16_384) fail('INVALID_FRAME', 'events[].text invalid');
    ev.text = raw.text;
  }
  if (raw.toolName !== undefined) {
    const toolName = reqStr(raw.toolName, 'events[].toolName');
    if (toolName.length > 128) fail('INVALID_FRAME', 'events[].toolName too long');
    ev.toolName = toolName;
  }
  if (raw.callId !== undefined) {
    const callId = reqStr(raw.callId, 'events[].callId');
    if (callId.length > 256) fail('INVALID_FRAME', 'events[].callId too long');
    ev.callId = callId;
  }
  if (raw.detail !== undefined) {
    if (typeof raw.detail !== 'string' || raw.detail.length > 16_384) fail('INVALID_FRAME', 'events[].detail invalid');
    ev.detail = raw.detail;
  }
  if (raw.summary !== undefined) {
    if (typeof raw.summary !== 'string' || raw.summary.length > 1_024) fail('INVALID_FRAME', 'events[].summary invalid');
    ev.summary = raw.summary;
  }
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string' || raw.cwd.length > 1_024 || raw.cwd.includes('\0')) {
      fail('INVALID_FRAME', 'events[].cwd invalid');
    }
    ev.cwd = raw.cwd;
  }
  if (raw.exitCode !== undefined) {
    if (typeof raw.exitCode !== 'number' || !Number.isSafeInteger(raw.exitCode)) {
      fail('INVALID_FRAME', 'events[].exitCode invalid');
    }
    ev.exitCode = raw.exitCode;
  }
  if (raw.isError !== undefined) {
    if (typeof raw.isError !== 'boolean') fail('INVALID_FRAME', 'events[].isError invalid');
    ev.isError = raw.isError;
  }
  return ev;
}

const parseTurnBase = (r: Record<string, unknown>): TurnBase => ({
  turnId: reqStr(r.turnId, 'turnId'), leaseEpoch: reqPosInt(r.leaseEpoch, 'leaseEpoch'), ts: reqNonNeg(r.ts, 'ts'),
});

function attachMeta(r: Record<string, unknown>, t: TurnMeta): void {
  if (r.traceparent !== undefined) {
    if (typeof r.traceparent !== 'string' || !isValidTraceparent(r.traceparent)) fail('INVALID_TRACEPARENT', 'Invalid W3C traceparent');
    t.traceparent = r.traceparent;
  }
  if (r.telemetry !== undefined) t.telemetry = parseTelemetry(r.telemetry);
}

export function validateFrame(raw: unknown): NodeProtocolFrame {
  if (!isObj(raw)) fail('INVALID_FRAME', 'Protocol frame must be a JSON object');
  const type = typeof raw.type === 'string' ? raw.type : fail('INVALID_FRAME', 'Frame requires string "type"');
  if ((type === 'node.hello' || type === 'node.heartbeat') && raw.capabilityManifest !== undefined) {
    parseCapabilityManifest(raw.capabilityManifest, `${type}.capabilityManifest`);
  }
  assertProtocolHygiene(raw, 'frame');
  const secretHit = findSecretViolation(raw, 'frame');
  if (secretHit) fail('SECRET_VIOLATION', secretHit);

  switch (type) {
    case 'node.hello': {
      const f: NodeHelloFrame = {
        type, protocolVersion: reqVer(raw.protocolVersion), nodeId: reqStr(raw.nodeId, 'nodeId'),
        os: reqStr(raw.os, 'os'), arch: reqStr(raw.arch, 'arch'),
        runtimes: parseArr(raw.runtimes, 'runtimes', 'INVALID_RUNTIME', parseRuntime),
        activeLeases: parseArr(raw.activeLeases, 'activeLeases', 'INVALID_LEASE_TOKEN', parseLeaseToken),
        ts: reqNonNeg(raw.ts, 'ts'),
      };
      if (raw.onlyIfVacant !== undefined) {
        if (typeof raw.onlyIfVacant !== 'boolean') fail('INVALID_FRAME', 'node.hello.onlyIfVacant must be boolean');
        f.onlyIfVacant = raw.onlyIfVacant;
      }
      if (raw.status !== undefined) {
        if (typeof raw.status !== 'string' || !VALID_NODE_STATUS.has(raw.status as NodeStatus)) fail('INVALID_FRAME', 'node.hello.status invalid');
        f.status = raw.status as NodeStatus;
      }
      if (raw.placement !== undefined) {
        if (typeof raw.placement !== 'string' || !VALID_NODE_PLACEMENT.has(raw.placement as NodePlacement)) {
          fail('INVALID_FRAME', 'node.hello.placement invalid');
        }
        f.placement = raw.placement as NodePlacement;
      }
      if (raw.capabilities !== undefined) {
        f.capabilities = parseArr(raw.capabilities, 'capabilities', 'INVALID_FRAME', (c) => reqStr(c, 'capability'));
      }
      if (raw.transportMode !== undefined) {
        if (typeof raw.transportMode !== 'string' || !VALID_TRANSPORT_MODE.has(raw.transportMode as NodeTransportMode)) {
          fail('INVALID_FRAME', 'node.hello.transportMode invalid');
        }
        f.transportMode = raw.transportMode as NodeTransportMode;
      }
      if (raw.manifestRev !== undefined) f.manifestRev = reqNonNegInt(raw.manifestRev, 'manifestRev');
      if (raw.capabilityManifest !== undefined) {
        f.capabilityManifest = parseCapabilityManifest(raw.capabilityManifest, 'node.hello.capabilityManifest');
      }
      if (raw.features !== undefined) {
        f.features = parseArr(raw.features, 'features', 'INVALID_FRAME', (feat) => reqStr(feat, 'feature'));
      }
      if (raw.appVersion !== undefined) f.appVersion = reqStr(raw.appVersion, 'appVersion');
      if (raw.nodeSha !== undefined) f.nodeSha = reqStr(raw.nodeSha, 'nodeSha');
      return f;
    }
    case 'control.hello_ack': {
      const f: ControlHelloAckFrame = {
        type, protocolVersion: reqVer(raw.protocolVersion), nodeId: reqStr(raw.nodeId, 'nodeId'),
        sessionId: reqStr(raw.sessionId, 'sessionId'),
        heartbeatIntervalMs: reqPosInt(raw.heartbeatIntervalMs, 'heartbeatIntervalMs'),
        graceDisconnectMs: reqPosInt(raw.graceDisconnectMs, 'graceDisconnectMs'),
        reconciledLeases: parseArr(raw.reconciledLeases, 'reconciledLeases', 'INVALID_FRAME', (it) => {
          if (!isObj(it) || (it.action !== 'continue' && it.action !== 'cancel_stale')) fail('INVALID_FRAME', 'Invalid reconciledLease');
          const d: LeaseReconcileDirective = { turnId: reqStr(it.turnId, 'turnId'), leaseEpoch: reqPosInt(it.leaseEpoch, 'leaseEpoch'), action: it.action };
          if (it.reason !== undefined) d.reason = reqStr(it.reason, 'reason');
          return d;
        }),
        ts: reqNonNeg(raw.ts, 'ts'),
      };
      if (raw.features !== undefined) {
        f.features = parseArr(raw.features, 'features', 'INVALID_FRAME', (feat) => reqStr(feat, 'feature'));
      }
      if (raw.appVersion !== undefined) f.appVersion = reqStr(raw.appVersion, 'appVersion');
      if (raw.nodeSha !== undefined) f.nodeSha = reqStr(raw.nodeSha, 'nodeSha');
      return f;
    }
    case 'node.heartbeat': {
      const f: NodeHeartbeatFrame = {
        type, nodeId: reqStr(raw.nodeId, 'nodeId'),
        runtimes: parseArr(raw.runtimes, 'runtimes', 'INVALID_RUNTIME', parseRuntime),
        activeLeases: parseArr(raw.activeLeases, 'activeLeases', 'INVALID_LEASE_TOKEN', parseLeaseToken),
        ts: reqNonNeg(raw.ts, 'ts'),
      };
      if (raw.status !== undefined) {
        if (typeof raw.status !== 'string' || !VALID_NODE_STATUS.has(raw.status as NodeStatus)) fail('INVALID_FRAME', 'node.heartbeat.status invalid');
        f.status = raw.status as NodeStatus;
      }
      if (raw.drainReason !== undefined) f.drainReason = reqStr(raw.drainReason, 'drainReason');
      if (raw.capabilities !== undefined) {
        f.capabilities = parseArr(raw.capabilities, 'capabilities', 'INVALID_FRAME', (c) => reqStr(c, 'capability'));
      }
      if (raw.manifestRev !== undefined) f.manifestRev = reqNonNegInt(raw.manifestRev, 'manifestRev');
      if (raw.capabilityManifest !== undefined) {
        f.capabilityManifest = parseCapabilityManifest(raw.capabilityManifest, 'node.heartbeat.capabilityManifest');
      }
      if (raw.features !== undefined) {
        f.features = parseArr(raw.features, 'features', 'INVALID_FRAME', (feat) => reqStr(feat, 'feature'));
      }
      return f;
    }
    case 'control.heartbeat_ack':
      return { type, nodeId: reqStr(raw.nodeId, 'nodeId'), ts: reqNonNeg(raw.ts, 'ts') };
    case 'turn.assign': {
      const actionScope = reqStr(raw.actionScope, 'actionScope');
      try { validateActionScopeText(actionScope); } catch (err) {
        if (err instanceof ActionScopeError) fail(err.code === 'FORBIDDEN_CONTENT' ? 'FORBIDDEN_FIELD' : 'INVALID_ACTION_SCOPE', err.message);
        throw err;
      }
      const f: TurnAssignFrame = { type, ...parseTurnBase(raw), agentType: reqStr(raw.agentType, 'agentType'), actionScope };
      if (raw.model !== undefined) f.model = reqStr(raw.model, 'model');
      if (raw.sandboxMode !== undefined) {
        if (typeof raw.sandboxMode !== 'string' || !VALID_SANDBOX_MODE.has(raw.sandboxMode as TurnSandboxMode)) {
          fail('INVALID_FRAME', 'turn.assign.sandboxMode invalid');
        }
        f.sandboxMode = raw.sandboxMode as TurnSandboxMode;
      }
      if (raw.requiredCapabilities !== undefined) {
        f.requiredCapabilities = parseArr(raw.requiredCapabilities, 'requiredCapabilities', 'INVALID_FRAME', (c) => reqStr(c, 'requiredCapability'));
      }
      if (raw.actorId !== undefined) f.actorId = reqStr(raw.actorId, 'actorId');
      if (raw.issueId !== undefined) f.issueId = reqStr(raw.issueId, 'issueId');
      if (raw.sessionId !== undefined) f.sessionId = reqStr(raw.sessionId, 'sessionId');
      if (raw.worktreeLeaseId !== undefined) f.worktreeLeaseId = reqStr(raw.worktreeLeaseId, 'worktreeLeaseId');
      if (raw.worktreePath !== undefined) {
        const wp = reqStr(raw.worktreePath, 'worktreePath');
        if (wp.includes('\0')) fail('INVALID_FRAME', 'Invalid "worktreePath"');
        f.worktreePath = wp;
      }
      if (raw.branch !== undefined) f.branch = reqStr(raw.branch, 'branch');
      if (raw.blobRefs !== undefined) {
        f.blobRefs = parseArr(raw.blobRefs, 'blobRefs', 'INVALID_FRAME', (r) =>
          typeof r === 'string' && SHA256_RE.test(r) ? r : fail('INVALID_FRAME', 'Invalid blobRef sha256'));
      }
      if (raw.workspaceTruncation !== undefined) {
        const info = raw.workspaceTruncation;
        if (!isObj(info) || typeof info.truncated !== 'boolean') fail('INVALID_FRAME', 'Invalid workspaceTruncation');
        f.workspaceTruncation = {
          truncated: info.truncated,
          omittedFiles: reqNonNegInt(info.omittedFiles, 'omittedFiles'),
          includedFiles: reqNonNegInt(info.includedFiles, 'includedFiles'),
          includedBytes: reqNonNegInt(info.includedBytes, 'includedBytes'),
          ...(info.reason !== undefined ? { reason: reqStr(info.reason, 'reason') } : {}),
        };
      }
      if (raw.inputManifestSha256 !== undefined) {
        if (typeof raw.inputManifestSha256 !== 'string' || !SHA256_RE.test(raw.inputManifestSha256)) {
          fail('INVALID_FRAME', 'Invalid inputManifestSha256');
        }
        f.inputManifestSha256 = raw.inputManifestSha256;
      }
      if (raw.timeoutMs !== undefined) f.timeoutMs = reqPosInt(raw.timeoutMs, 'timeoutMs');
      if (raw.goals !== undefined) {
        if (typeof raw.goals !== 'boolean') fail('INVALID_FRAME', 'turn.assign.goals must be boolean');
        f.goals = raw.goals;
      }
      if (raw.effort !== undefined) {
        if (typeof raw.effort !== 'string' || !VALID_TURN_EFFORT.has(raw.effort as TurnEffort)) {
          fail('INVALID_FRAME', 'turn.assign.effort invalid');
        }
        f.effort = raw.effort as TurnEffort;
      }
      if (raw.subagents !== undefined) {
        if (typeof raw.subagents !== 'boolean') fail('INVALID_FRAME', 'turn.assign.subagents must be boolean');
        f.subagents = raw.subagents;
      }
      attachMeta(raw, f);
      return f;
    }
    case 'turn.ack': {
      if (typeof raw.accepted !== 'boolean') fail('INVALID_FRAME', 'turn.ack.accepted must be boolean');
      const f: TurnAckFrame = { type, ...parseTurnBase(raw), accepted: raw.accepted };
      if (raw.reason !== undefined) f.reason = reqStr(raw.reason, 'reason');
      return f;
    }
    case 'turn.progress': {
      if (raw.status !== 'running' && raw.status !== 'streaming') fail('INVALID_FRAME', 'turn.progress.status invalid');
      const f: TurnProgressFrame = { type, ...parseTurnBase(raw), status: raw.status };
      if (raw.summary !== undefined) {
        if (typeof raw.summary !== 'string') fail('INVALID_FRAME', 'summary must be string');
        f.summary = raw.summary;
      }
      if (raw.events !== undefined) {
        if (!Array.isArray(raw.events) || raw.events.length > MAX_TURN_PROGRESS_EVENTS) {
          fail('INVALID_FRAME', 'turn.progress.events invalid');
        }
        f.events = raw.events.map(parseRemoteTraceEvent);
      }
      attachMeta(raw, f);
      return f;
    }
    case 'turn.complete': {
      if (raw.outcome !== 'ok' && raw.outcome !== 'error' && raw.outcome !== 'cancelled') fail('INVALID_FRAME', 'outcome invalid');
      const f: TurnCompleteFrame = { type, ...parseTurnBase(raw), outcome: raw.outcome };
      if (raw.outputSha256 !== undefined) {
        if (typeof raw.outputSha256 !== 'string' || !SHA256_RE.test(raw.outputSha256)) fail('INVALID_FRAME', 'Invalid outputSha256');
        f.outputSha256 = raw.outputSha256;
      }
      if (raw.sessionId !== undefined) {
        const sid = reqStr(raw.sessionId, 'sessionId');
        if (sid.length > 256 || /[\x00-\x1f\x7f]/.test(sid)) fail('INVALID_FRAME', 'Invalid sessionId');
        f.sessionId = sid;
      }
      if (raw.error !== undefined) f.error = reqStr(raw.error, 'error');
      attachMeta(raw, f);
      return f;
    }
    case 'turn.complete_ack': {
      const f: TurnCompleteAckFrame = { type, ...parseTurnBase(raw) };
      if (raw.accepted !== undefined) {
        if (typeof raw.accepted !== 'boolean') fail('INVALID_FRAME', 'turn.complete_ack.accepted must be boolean');
        f.accepted = raw.accepted;
      }
      if (raw.reason !== undefined) f.reason = reqStr(raw.reason, 'reason');
      return f;
    }
    case 'turn.cancel': return { type, ...parseTurnBase(raw), reason: reqStr(raw.reason, 'reason') };
    case 'workspace.cleanup': {
      const f: WorkspaceCleanupFrame = {
        type,
        actorId: reqStr(raw.actorId, 'actorId'),
        ts: reqNonNeg(raw.ts, 'ts'),
      };
      if (raw.issueId !== undefined) f.issueId = reqStr(raw.issueId, 'issueId');
      if (raw.reason !== undefined) f.reason = reqStr(raw.reason, 'reason');
      return f;
    }
    case 'protocol.error': return { type, code: reqStr(raw.code, 'code'), message: reqStr(raw.message, 'message'), ts: reqNonNeg(raw.ts, 'ts') };
    default: return fail('INVALID_FRAME', `Unknown frame type: ${type}`);
  }
}

export function encodeFrame(frame: NodeProtocolFrame): string {
  if (!isObj(frame) || typeof frame.type !== 'string') fail('INVALID_FRAME', 'Frame must be an object with string "type"');
  if ((frame.type === 'node.hello' || frame.type === 'node.heartbeat') && frame.capabilityManifest !== undefined) {
    parseCapabilityManifest(frame.capabilityManifest, `${frame.type}.capabilityManifest`);
  }
  if (frame.type === 'turn.complete_ack') {
    if (frame.accepted !== undefined && typeof frame.accepted !== 'boolean') {
      fail('INVALID_FRAME', 'turn.complete_ack.accepted must be boolean');
    }
    if (frame.reason !== undefined) reqStr(frame.reason, 'reason');
  }
  assertProtocolHygiene(frame, 'frame');
  const secretHit = findSecretViolation(frame, 'frame');
  if (secretHit) fail('SECRET_VIOLATION', secretHit);
  return JSON.stringify(frame);
}

export function decodeFrame(raw: string): NodeProtocolFrame {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (err) {
    fail('INVALID_JSON', `Malformed JSON frame: ${err instanceof Error ? err.message : String(err)}`);
  }
  return validateFrame(parsed);
}

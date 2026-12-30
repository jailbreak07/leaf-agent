// Control Plane reverse-connect WSS server (Route A Milestone A1).

import { ConnectionMetrics, type DisconnectReason } from '../../platform/src/index.ts';
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { validateActionScopeText } from './action-scope.ts';
import { sanitizePlatformCapabilities } from './platform-tags.ts';
import {
  DEFAULT_GRACE_DISCONNECT_MS,
  LeaseStateMachine,
  isActiveLeaseState,
  type CancelTurnResult,
  type CompleteTurnMeta,
  type CompleteTurnResult,
  type LeaseTransitionEvent,
  type TurnLeaseRecord,
} from './lease-state.ts';
import {
  GIT_SYNC_FEATURE, PROTOCOL_VERSION, ProtocolValidationError, assertProtocolHygiene, decodeFrame, encodeFrame,
  type LeaseReconcileDirective, type NodeHeartbeatFrame, type NodeHelloFrame, type NodePlacement,
  type NodeProtocolFrame, type NodeStatus, type NodeTransportMode, type RuntimeCapability,
  type TurnAckFrame, type TurnAssignFrame, type TurnCompleteFrame, type TurnEffort, type TurnProgressFrame,
  type TurnSandboxMode, type TurnTelemetry,
} from './protocol.ts';
import {
  DEFAULT_MAX_WS_FRAGMENTS, DEFAULT_MAX_WS_PAYLOAD_BYTES, Rfc6455ServerConnection,
  classifyAuthFailure, createTokenAuthenticator, startWebSocketPings, upgradeHttpToWebSocket,
  type AuthFailureHttpResponse, type AuthResult, type TransportConnection,
} from './rfc6455.ts';
import type { PreAuthRequestResult } from './token-auth.ts';

export interface RegisteredNodeState {
  nodeId: string; os: string; arch: string; runtimes: RuntimeCapability[];
  status?: NodeStatus;
  ownerConnId?: string;
  placement?: NodePlacement;
  capabilities?: string[];
  transportMode?: NodeTransportMode;
  manifestRev?: number;
  capabilityManifest?: Record<string, unknown>;
  keyId?: string;
  features?: string[];
  appVersion?: string;
  nodeSha?: string;
  connected: boolean; sessionId: string; connectedAt: number; lastSeenAt: number;
}

export interface ConnectionAuthScope {
  authScheme?: 'bearer' | 'leafsig';
  allowedNodeId?: string;
  allowedPlacement?: NodePlacement;
  allowedCapabilities?: readonly string[];
  keyId?: string;
}

export interface DispatchTurnRequest {
  turnId: string; nodeId: string; agentType: string; actionScope: string;
  leaseEpoch?: number;
  model?: string; sandboxMode?: TurnSandboxMode; requiredCapabilities?: readonly string[];
  actorId?: string; issueId?: string; sessionId?: string; worktreeLeaseId?: string; worktreePath?: string; branch?: string;
  workspaceTruncation?: TurnAssignFrame['workspaceTruncation'];
  blobRefs?: readonly string[]; inputManifestSha256?: string; timeoutMs?: number;
  effort?: TurnEffort; subagents?: boolean;
  traceparent?: string; telemetry?: TurnTelemetry;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VALID_SANDBOX_MODES = new Set<TurnSandboxMode>(['read_only', 'workspace_write', 'full_access']);
const VALID_TURN_EFFORTS = new Set<TurnEffort>([
  'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent',
]);

const cloneRuntime = (r: RuntimeCapability): RuntimeCapability => ({
  ...r,
  ...(r.models !== undefined ? { models: [...r.models] } : {}),
  ...(r.sandboxModes !== undefined ? { sandboxModes: [...r.sandboxModes] } : {}),
});

const cloneNode = (n: RegisteredNodeState): RegisteredNodeState => ({
  ...n,
  runtimes: n.runtimes.map(cloneRuntime),
  ...(n.capabilities !== undefined ? { capabilities: [...n.capabilities] } : {}),
  ...(n.capabilityManifest !== undefined ? { capabilityManifest: structuredClone(n.capabilityManifest) } : {}),
  ...(n.features !== undefined ? { features: [...n.features] } : {}),
});

function trimAllowedCapabilities(
  rawCaps: readonly string[],
  allowedCapabilities?: readonly string[],
): string[] {
  const allowedSet = allowedCapabilities !== undefined ? new Set(allowedCapabilities) : null;
  const seen = new Set<string>();
  const trimmed: string[] = [];
  for (const cap of rawCaps) {
    if (seen.has(cap)) continue;
    if (allowedSet !== null && !allowedSet.has(cap)) continue;
    seen.add(cap);
    trimmed.push(cap);
  }
  return trimmed;
}

function writeHttpErr(
  s: {
    destroyed: boolean;
    write: (d: string) => unknown;
    end?: (d?: string) => unknown;
    once?: (ev: string, fn: () => void) => unknown;
    destroy: () => void;
  },
  status: string,
  extraHeaders?: Record<string, string>,
): void {
  if (!s.destroyed) {
    try {
      let headerBlock = '';
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          if (/^[A-Za-z0-9-]+$/.test(k) && !/[\r\n]/.test(v)) {
            headerBlock += `${k}: ${v}\r\n`;
          }
        }
      }
      const resp = `HTTP/1.1 ${status}\r\n${headerBlock}Connection: close\r\nContent-Length: 0\r\n\r\n`;
      if (typeof s.end === 'function') {
        s.once?.('finish', () => { if (!s.destroyed) s.destroy(); });
        s.end(resp);
        return;
      }
      s.write(resp);
    } catch { /* ignore */ }
  }
  try { s.destroy(); } catch { /* ignore */ }
}

function sendErr(c: TransportConnection, code: string, message: string, ts = Date.now()): void {
  // Error replies also run in timers and rejection handlers.
  try { c.send(encodeFrame({ type: 'protocol.error', code, message, ts })); }
  catch { c.close(1011, 'protocol_error_send_failed'); }
}

function extractAuthScope(
  authRes: AuthResult | undefined,
): { ok: true; authScope?: ConnectionAuthScope } | { ok: false; failure: AuthFailureHttpResponse } {
  if (authRes === undefined) return { ok: true };
  if (!(typeof authRes === 'boolean' ? authRes : authRes.ok)) {
    return { ok: false, failure: classifyAuthFailure(authRes) };
  }
  if (typeof authRes !== 'object') return { ok: true };
  return {
    ok: true,
    authScope: {
      ...(authRes.authScheme !== undefined ? { authScheme: authRes.authScheme } : {}),
      ...(authRes.allowedNodeId !== undefined ? { allowedNodeId: authRes.allowedNodeId } : {}),
      ...(authRes.allowedPlacement !== undefined ? { allowedPlacement: authRes.allowedPlacement } : {}),
      ...(authRes.allowedCapabilities !== undefined ? { allowedCapabilities: [...authRes.allowedCapabilities] } : {}),
      ...(authRes.keyId !== undefined ? { keyId: authRes.keyId } : {}),
    },
  };
}

function mergeReconcileDirectives(
  base: readonly LeaseReconcileDirective[],
  extra: readonly LeaseReconcileDirective[] | void,
  completingTurns?: ReadonlySet<string>,
  unknownTurnWins?: ReadonlySet<string>,
): LeaseReconcileDirective[] {
  if (!extra || extra.length === 0) return [...base];
  const byTurn = new Map<string, LeaseReconcileDirective>();
  for (const d of base) byTurn.set(d.turnId, d);
  for (const d of extra) {
    const existing = byTurn.get(d.turnId);
    const unknownWins = unknownTurnWins?.has(d.turnId) === true;
    if (!existing) {
      byTurn.set(d.turnId, d);
    } else if (d.action === 'cancel_stale' && (d.reason !== 'unknown_turn' || unknownWins)) {
      byTurn.set(d.turnId, d);
    } else if (d.action === 'continue') {
      if (d.leaseEpoch !== existing.leaseEpoch) {
        byTurn.set(d.turnId, {
          turnId: d.turnId,
          leaseEpoch: existing.leaseEpoch,
          action: 'cancel_stale',
          reason: 'stale_epoch',
        });
      } else if (
        existing.action === 'cancel_stale' &&
        ((existing.reason === 'already_cancelled' && completingTurns?.has(d.turnId) === true) ||
          (existing.reason === 'unknown_turn' && !unknownTurnWins?.has(d.turnId)))
      ) {
        byTurn.set(d.turnId, { turnId: d.turnId, leaseEpoch: d.leaseEpoch, action: 'continue' });
      }
    }
  }
  return [...byTurn.values()];
}

function buildRegisteredNodeState(
  frame: NodeHelloFrame,
  ownerConnId: string,
  effectivePlacement: NodePlacement,
  effectiveCapabilities: string[] | undefined,
  authScope: ConnectionAuthScope,
  sessionId: string,
  now: number,
): RegisteredNodeState {
  return {
    nodeId: frame.nodeId,
    os: frame.os,
    arch: frame.arch,
    runtimes: frame.runtimes.map(cloneRuntime),
    status: frame.status ?? 'online',
    ownerConnId,
    placement: effectivePlacement,
    ...(effectiveCapabilities !== undefined ? { capabilities: [...effectiveCapabilities] } : {}),
    ...(frame.transportMode !== undefined ? { transportMode: frame.transportMode } : {}),
    ...(frame.manifestRev !== undefined ? { manifestRev: frame.manifestRev } : {}),
    ...(frame.capabilityManifest !== undefined ? { capabilityManifest: structuredClone(frame.capabilityManifest) } : {}),
    ...(authScope.keyId !== undefined ? { keyId: authScope.keyId } : {}),
    ...(frame.features !== undefined ? { features: [...frame.features] } : {}),
    ...(frame.appVersion !== undefined ? { appVersion: frame.appVersion } : {}),
    ...(frame.nodeSha !== undefined ? { nodeSha: frame.nodeSha } : {}),
    connected: true,
    sessionId,
    connectedAt: now,
    lastSeenAt: now,
  };
}

function resolveHelloAbortReason(
  conn: TransportConnection,
  revoked: boolean,
  observedCloseReason: string | undefined,
): string {
  if (observedCloseReason !== undefined) return observedCloseReason;
  if (revoked) return 'credential_revoked';
  if (conn instanceof Rfc6455ServerConnection && conn.getCloseInfo().closed) {
    return conn.getCloseInfo().reason || 'transport_closed';
  }
  return 'transport_closed';
}

function applyReconciledHandshakeLeases(
  leaseMachine: LeaseStateMachine,
  reopenedLeases: Map<string, TurnLeaseRecord>,
  emitReopenedTransition: (event: LeaseTransitionEvent) => void,
  trimTerminalReopenedLeases: () => void,
  nodeId: string,
  activeLeases: NodeHelloFrame['activeLeases'],
  extraDirectives: LeaseReconcileDirective[] | void,
  commitNow: number,
): { mergedDirectives: LeaseReconcileDirective[]; missingTurnIds: string[] } {
  const completingTurns = new Set<string>();
  const reportedReopenedTurns = new Set<string>();
  for (const tok of activeLeases) {
    if (reopenedLeases.get(tok.turnId)?.leaseEpoch === tok.leaseEpoch) reportedReopenedTurns.add(tok.turnId);
    if (tok.state === 'completing') completingTurns.add(tok.turnId);
  }
  const reconciled = leaseMachine.reconcileNodeHandshake(nodeId, activeLeases, commitNow);
  for (const turnId of reconciled.missingTurnIds) {
    leaseMachine.cancelTurn(turnId, 'missing_after_reconnect', undefined, commitNow, nodeId);
  }
  const missingSet = new Set<string>(reconciled.missingTurnIds);
  for (const [turnId, reopened] of reopenedLeases.entries()) {
    if (reopened.nodeId === nodeId && isActiveLeaseState(reopened.state) && !reportedReopenedTurns.has(turnId)) {
      const from = reopened.state;
      reopened.state = 'cancelled';
      reopened.updatedAt = commitNow;
      reopened.completedAt = commitNow;
      reopened.disconnectedAt = null;
      reopened.graceExpiresAt = null;
      reopened.outcome = 'cancelled';
      reopened.cancelReason = 'missing_after_reconnect';
      trimTerminalReopenedLeases();
      emitReopenedTransition({
        turnId,
        nodeId,
        leaseEpoch: reopened.leaseEpoch,
        from,
        to: 'cancelled',
        reason: 'missing_after_reconnect',
        ts: commitNow,
      });
      missingSet.add(turnId);
    }
  }
  const baseDirectives = reconciled.directives.map((d): LeaseReconcileDirective => {
    const reopened = reopenedLeases.get(d.turnId);
    if (!reopened) return d;
    const base = leaseMachine.getLease(d.turnId);
    if (base && base.leaseEpoch > reopened.leaseEpoch) return d;
    if (reopened.nodeId !== nodeId) {
      return { turnId: d.turnId, leaseEpoch: d.leaseEpoch, action: 'cancel_stale', reason: 'node_mismatch' };
    }
    if (reopened.leaseEpoch !== d.leaseEpoch) {
      return { turnId: d.turnId, leaseEpoch: d.leaseEpoch, action: 'cancel_stale', reason: 'stale_epoch' };
    }
    if (!isActiveLeaseState(reopened.state)) {
      return { turnId: d.turnId, leaseEpoch: d.leaseEpoch, action: 'cancel_stale', reason: `already_${reopened.state}` };
    }
    const prev = reopened.state;
    reopened.state = 'connected';
    reopened.updatedAt = commitNow;
    reopened.disconnectedAt = null;
    reopened.graceExpiresAt = null;
    if (completingTurns.has(d.turnId)) reopened.completing = true;
    emitReopenedTransition({
      turnId: d.turnId,
      nodeId,
      leaseEpoch: reopened.leaseEpoch,
      from: prev,
      to: 'connected',
      reason: 'reconciled_reconnect',
      ts: commitNow,
    });
    return { turnId: d.turnId, leaseEpoch: d.leaseEpoch, action: 'continue' };
  });

  const unknownTurnWins = new Set<string>();
  for (const d of extraDirectives ?? []) {
    if (d.action !== 'cancel_stale' || d.reason !== 'unknown_turn') continue;
    const localLease = leaseMachine.getLease(d.turnId);
    const reopened = reopenedLeases.get(d.turnId);
    if ((localLease && isActiveLeaseState(localLease.state)) || (reopened && isActiveLeaseState(reopened.state))) {
      unknownTurnWins.add(d.turnId);
    }
  }
  const mergedDirectives = mergeReconcileDirectives(baseDirectives, extraDirectives, completingTurns, unknownTurnWins);
  for (const d of mergedDirectives) {
    if (d.action === 'continue') {
      const existingBase = leaseMachine.getLease(d.turnId);
      if (!existingBase) {
        leaseMachine.adoptActiveLease(
          d.turnId,
          nodeId,
          d.leaseEpoch,
          commitNow,
          completingTurns.has(d.turnId) ? { completing: true } : undefined,
        );
      } else if (
        !reopenedLeases.has(d.turnId) &&
        existingBase.state === 'cancelled' &&
        existingBase.nodeId === nodeId &&
        existingBase.leaseEpoch === d.leaseEpoch &&
        completingTurns.has(d.turnId)
      ) {
        const reopened: TurnLeaseRecord = {
          turnId: d.turnId,
          nodeId,
          leaseEpoch: d.leaseEpoch,
          state: 'connected',
          createdAt: commitNow,
          updatedAt: commitNow,
          disconnectedAt: null,
          graceExpiresAt: null,
          completedAt: null,
          completing: true,
        };
        reopenedLeases.set(d.turnId, reopened);
        emitReopenedTransition({
          turnId: d.turnId,
          nodeId,
          leaseEpoch: d.leaseEpoch,
          from: 'cancelled',
          to: 'connected',
          reason: 'adopted_on_reconnect',
          ts: commitNow,
        });
      }
    } else if (d.action === 'cancel_stale') {
      const localLease = leaseMachine.getLease(d.turnId);
      if (localLease && localLease.nodeId === nodeId && localLease.leaseEpoch === d.leaseEpoch) {
        leaseMachine.cancelTurn(
          d.turnId,
          d.reason ? `kernel_reconcile:${d.reason}` : 'kernel_reconcile:cancel_stale',
          d.leaseEpoch,
          commitNow,
          nodeId,
        );
      }
      const reopened = reopenedLeases.get(d.turnId);
      if (reopened && reopened.nodeId === nodeId && reopened.leaseEpoch === d.leaseEpoch && isActiveLeaseState(reopened.state)) {
        const from = reopened.state;
        const cancelReason = d.reason ? `kernel_reconcile:${d.reason}` : 'kernel_reconcile:cancel_stale';
        reopened.state = 'cancelled';
        reopened.updatedAt = commitNow;
        reopened.completedAt = commitNow;
        reopened.disconnectedAt = null;
        reopened.graceExpiresAt = null;
        reopened.outcome = 'cancelled';
        reopened.cancelReason = cancelReason;
        trimTerminalReopenedLeases();
        emitReopenedTransition({
          turnId: d.turnId,
          nodeId,
          leaseEpoch: d.leaseEpoch,
          from,
          to: 'cancelled',
          reason: cancelReason,
          ts: commitNow,
        });
      }
    }
  }
  return { mergedDirectives, missingTurnIds: [...missingSet] };
}

function buildCandidateHeartbeatNode(
  node: RegisteredNodeState,
  frame: NodeHeartbeatFrame,
  effectiveCaps: string[] | undefined,
  now: number,
): RegisteredNodeState {
  return {
    ...cloneNode(node),
    runtimes: frame.runtimes.map(cloneRuntime),
    ...(frame.features !== undefined ? { features: [...frame.features] } : {}),
    ...(frame.status !== undefined ? { status: frame.status } : {}),
    ...(effectiveCaps !== undefined ? { capabilities: [...effectiveCaps] } : {}),
    ...(frame.manifestRev !== undefined ? { manifestRev: frame.manifestRev } : {}),
    ...(frame.capabilityManifest !== undefined ? { capabilityManifest: structuredClone(frame.capabilityManifest) } : {}),
    lastSeenAt: now,
  };
}

function applyHeartbeatToLiveNode(
  liveNode: RegisteredNodeState,
  frame: NodeHeartbeatFrame,
  effectiveCaps: string[] | undefined,
  now: number,
): void {
  liveNode.runtimes = frame.runtimes.map(cloneRuntime);
  if (frame.features !== undefined) liveNode.features = [...frame.features];
  if (frame.status !== undefined) liveNode.status = frame.status;
  if (effectiveCaps !== undefined) liveNode.capabilities = [...effectiveCaps];
  if (frame.manifestRev !== undefined) liveNode.manifestRev = frame.manifestRev;
  if (frame.capabilityManifest !== undefined) liveNode.capabilityManifest = structuredClone(frame.capabilityManifest);
  liveNode.lastSeenAt = now;
}

function validateDispatchTurnInput(req: DispatchTurnRequest): boolean {
  assertProtocolHygiene(req, 'turn.assign');
  validateActionScopeText(req.actionScope);
  if (req.leaseEpoch !== undefined && (typeof req.leaseEpoch !== 'number' || !Number.isInteger(req.leaseEpoch) || req.leaseEpoch < 1)) {
    return false;
  }
  if (req.inputManifestSha256 !== undefined && !SHA256_HEX_RE.test(req.inputManifestSha256)) return false;
  if (req.model !== undefined && (typeof req.model !== 'string' || req.model.trim().length === 0)) return false;
  if (req.issueId !== undefined && (typeof req.issueId !== 'string' || req.issueId.trim().length === 0 || /[\x00-\x1f\x7f]/.test(req.issueId))) return false;
  if (req.sandboxMode !== undefined && !VALID_SANDBOX_MODES.has(req.sandboxMode)) return false;
  if (
    req.requiredCapabilities !== undefined &&
    (!Array.isArray(req.requiredCapabilities) ||
      req.requiredCapabilities.some((c) => typeof c !== 'string' || c.trim().length === 0))
  ) {
    return false;
  }
  if (req.timeoutMs !== undefined && (typeof req.timeoutMs !== 'number' || !Number.isInteger(req.timeoutMs) || req.timeoutMs < 1)) {
    return false;
  }
  if (req.effort !== undefined && (typeof req.effort !== 'string' || !VALID_TURN_EFFORTS.has(req.effort))) {
    return false;
  }
  if (req.subagents !== undefined && typeof req.subagents !== 'boolean') {
    return false;
  }
  return true;
}

function buildTurnAssignFrame(
  req: DispatchTurnRequest,
  leaseEpoch: number,
  ts: number,
): TurnAssignFrame {
  return {
    type: 'turn.assign', turnId: req.turnId, leaseEpoch,
    agentType: req.agentType, actionScope: req.actionScope, ts,
    ...(req.model !== undefined ? { model: req.model } : {}),
    ...(req.sandboxMode !== undefined ? { sandboxMode: req.sandboxMode } : {}),
    ...(req.requiredCapabilities !== undefined ? { requiredCapabilities: [...req.requiredCapabilities] } : {}),
    ...(req.actorId !== undefined ? { actorId: req.actorId } : {}),
    ...(req.issueId !== undefined ? { issueId: req.issueId } : {}),
    ...(req.sessionId !== undefined ? { sessionId: req.sessionId } : {}),
    ...(req.worktreeLeaseId !== undefined ? { worktreeLeaseId: req.worktreeLeaseId } : {}),
    ...(req.worktreePath !== undefined ? { worktreePath: req.worktreePath } : {}),
    ...(req.branch !== undefined ? { branch: req.branch } : {}),
    ...(req.blobRefs !== undefined ? { blobRefs: [...req.blobRefs] } : {}),
    ...(req.workspaceTruncation ? { workspaceTruncation: req.workspaceTruncation } : {}),
    ...(req.inputManifestSha256 !== undefined ? { inputManifestSha256: req.inputManifestSha256 } : {}),
    ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
    ...(req.effort !== undefined ? { effort: req.effort } : {}),
    ...(req.subagents !== undefined ? { subagents: req.subagents } : {}),
    ...(req.traceparent !== undefined ? { traceparent: req.traceparent } : {}),
    ...(req.telemetry !== undefined ? { telemetry: req.telemetry } : {}),
  };
}

export type DispatchTurnResult =
  | { ok: true; lease: TurnLeaseRecord }
  | { ok: false; reason: 'node_not_connected' | 'already_active' | 'already_completed' | 'invalid_input'; lease?: TurnLeaseRecord };

export const DEFAULT_HELLO_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_INBOUND_QUEUE_FRAMES = 128;
export const DEFAULT_MAX_INBOUND_QUEUE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_WS_CONNECTIONS = 128;
export const DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_MAX = 20;
export const DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_WINDOW_MS = 60_000;

export interface ControlPlaneWssServerOptions {
  host?: string; port?: number; path?: string;
  heartbeatIntervalMs?: number; helloTimeoutMs?: number; idleTimeoutMs?: number; idleCheckIntervalMs?: number;
  now?: () => number; features?: readonly string[]; appVersion?: string;
  graceDisconnectMs?: number; maxPayloadBytes?: number; maxFragments?: number;
  maxInboundQueueFrames?: number; maxInboundQueueBytes?: number;
  trustProxy?: boolean | 'loopback';
  maxConnections?: number;
  authFailRateLimitMax?: number;
  authFailRateLimitWindowMs?: number;
  nodeTokens?: Readonly<Record<string, string>>;
  authenticate?: (req: http.IncomingMessage, bodySha256Hex?: string) => AuthResult | Promise<AuthResult>;
  authenticateRequest?: (req: http.IncomingMessage, bodySha256Hex: string) => AuthResult | Promise<AuthResult>;
  preAuthenticateRequest?: (req: http.IncomingMessage) => PreAuthRequestResult | Promise<PreAuthRequestResult>;
  verifyNodeActive?: (nodeId: string, authScope: ConnectionAuthScope) => Promise<boolean> | boolean;
  leaseMachine?: LeaseStateMachine;
  onError?: (context: string, err: unknown) => void;
  onBeforeHelloAck?: (node: RegisteredNodeState, frame: NodeHelloFrame, ownerConnId: string) => Promise<LeaseReconcileDirective[] | void>;
  onHelloCommitted?: (node: RegisteredNodeState, frame: NodeHelloFrame, ownerConnId: string) => Promise<LeaseReconcileDirective[] | void>;
  onHelloAborted?: (info: { nodeId: string; ownerConnId: string; closeReason?: string }) => Promise<void> | void;
  onBeforeHeartbeatAck?: (node: RegisteredNodeState, frame: NodeHeartbeatFrame) => Promise<void>;
  onNodeRegistered?: (node: RegisteredNodeState, frame: NodeHelloFrame) => void;
  onNodeHeartbeat?: (node: RegisteredNodeState, frame: NodeHeartbeatFrame) => void;
  onNodeDisconnected?: (nodeId: string, closeReason: string, ownerConnId: string, affectedTurns: TurnLeaseRecord[]) => void;
  onMissingTurns?: (nodeId: string, missingTurnIds: string[]) => void;
  onTurnAck?: (frame: TurnAckFrame, nodeId: string) => void;
  onTurnProgress?: (frame: TurnProgressFrame, nodeId: string) => void;
  onTurnComplete?: (frame: TurnCompleteFrame, nodeId: string) => void;
}

const MAX_DISCONNECTED_NODE_TOMBSTONES = 256;
const MAX_REVOCATION_EPOCH_ENTRIES = 1024;
const MAX_HELLO_SEQ_ENTRIES = 1024;
const MAX_AUTH_FAIL_RATE_BUCKETS = 4096;

interface AuthFailRateBucket {
  count: number;
  resetAt: number;
}

function normalizePeerIpToken(raw: string | undefined | null): string | null {
  if (!raw) return null;
  let token = raw.trim();
  if (!token || token.length > 64) return null;
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']');
    if (closeIdx > 1) token = token.slice(1, closeIdx);
  } else {
    const firstColon = token.indexOf(':');
    if (firstColon > 0 && token.indexOf(':', firstColon + 1) === -1) {
      token = token.slice(0, firstColon);
    }
  }
  const lower = token.toLowerCase();
  const normalized = lower.startsWith('::ffff:') ? lower.slice(7) : lower;
  return net.isIP(normalized) ? normalized : null;
}

function isLoopbackPeerAddress(raw: string | undefined | null): boolean {
  const ip = normalizePeerIpToken(raw);
  if (!ip) return false;
  return ip === '::1' || ip.startsWith('127.');
}

function resolveUpgradePeerIp(
  req: http.IncomingMessage,
  trustProxy: boolean | 'loopback' | undefined,
): string {
  const remoteRaw = req.socket?.remoteAddress;
  const remoteIp = normalizePeerIpToken(remoteRaw) ?? 'unknown';
  const trusted =
    trustProxy === true ||
    (trustProxy === 'loopback' && isLoopbackPeerAddress(remoteRaw));
  if (!trusted) return remoteIp;
  const rawXff = req.headers['x-forwarded-for'];
  const headerVal = typeof rawXff === 'string' ? rawXff : Array.isArray(rawXff) ? rawXff.join(',') : undefined;
  if (headerVal) {
    const parts = headerVal.split(',');
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const ip = normalizePeerIpToken(parts[i]);
      if (ip) return ip;
    }
  }
  return remoteIp;
}

export class ControlPlaneWssServer {
  readonly connections = new ConnectionMetrics();
  readonly leaseMachine: LeaseStateMachine;
  private readonly ownsLeaseMachine: boolean;
  private readonly opts: ControlPlaneWssServerOptions;
  private readonly now: () => number;
  private readonly authFn?: (req: http.IncomingMessage, bodySha256Hex?: string) => AuthResult | Promise<AuthResult>;
  private httpServer: http.Server | null = null;
  private readonly nodes = new Map<string, RegisteredNodeState>();
  private readonly activeConns = new Map<string, TransportConnection>();
  private readonly helloAckedConns = new WeakSet<TransportConnection>();
  private readonly activeOwnerConnByNode = new Map<string, string>();
  private readonly allowedCapabilitiesByNode = new Map<string, readonly string[]>();
  private readonly connByOwnerId = new Map<string, TransportConnection>();
  private readonly connsByNode = new Map<string, Set<TransportConnection>>();
  private readonly revocationEpochByNode = new Map<string, number>();
  private revocationSeq = 0;
  private closed = false;
  private readonly allConns = new Set<TransportConnection>();
  private pendingUpgrades = 0;
  private readonly authFailBuckets = new Map<string, AuthFailRateBucket>();
  private readonly closeSchedulerByConn = new Map<TransportConnection, (reason: string) => void>();
  private readonly helloSeqByNode = new Map<string, number>();
  private readonly helloTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly idleTimers = new Set<ReturnType<typeof setInterval>>();
  private readonly reopenedCompletingLeases = new Map<string, TurnLeaseRecord>();
  private readonly reopenedGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly reopenedLeaseListeners = new Set<(event: LeaseTransitionEvent) => void>();

  constructor(opts: ControlPlaneWssServerOptions = {}) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.authFn = opts.authenticate ?? (opts.nodeTokens ? createTokenAuthenticator(opts.nodeTokens) : undefined);
    this.ownsLeaseMachine = !opts.leaseMachine;
    this.leaseMachine = opts.leaseMachine ?? new LeaseStateMachine({ graceDisconnectMs: opts.graceDisconnectMs ?? DEFAULT_GRACE_DISCONNECT_MS });
  }

  private resolveMaxConnections(): number {
    const raw = this.opts.maxConnections;
    return typeof raw === 'number' && Number.isFinite(raw) && raw >= 1
      ? Math.floor(raw)
      : DEFAULT_MAX_WS_CONNECTIONS;
  }

  private resolveAuthFailRateLimit(): { max: number; windowMs: number } {
    const rawMax = this.opts.authFailRateLimitMax;
    const rawWin = this.opts.authFailRateLimitWindowMs;
    const max =
      typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 1
        ? Math.floor(rawMax)
        : DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_MAX;
    const windowMs =
      typeof rawWin === 'number' && Number.isFinite(rawWin) && rawWin >= 1
        ? Math.floor(rawWin)
        : DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_WINDOW_MS;
    return { max, windowMs };
  }

  private checkAuthFailRateLimit(peerIp: string): { blocked: false } | { blocked: true; retryAfterSec: number } {
    const { max } = this.resolveAuthFailRateLimit();
    const now = this.now();
    const bucket = this.authFailBuckets.get(peerIp);
    if (!bucket) return { blocked: false };
    if (now >= bucket.resetAt) {
      this.authFailBuckets.delete(peerIp);
      return { blocked: false };
    }
    if (bucket.count >= max) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      return { blocked: true, retryAfterSec };
    }
    return { blocked: false };
  }

  private recordAuthFailure(peerIp: string): void {
    const { windowMs } = this.resolveAuthFailRateLimit();
    const now = this.now();
    const existing = this.authFailBuckets.get(peerIp);
    if (existing && now < existing.resetAt) {
      existing.count += 1;
      this.authFailBuckets.delete(peerIp);
      this.authFailBuckets.set(peerIp, existing);
      return;
    }
    if (existing) {
      this.authFailBuckets.delete(peerIp);
    }
    if (this.authFailBuckets.size >= MAX_AUTH_FAIL_RATE_BUCKETS) {
      for (const [k, b] of this.authFailBuckets) {
        if (now >= b.resetAt) this.authFailBuckets.delete(k);
        if (this.authFailBuckets.size < MAX_AUTH_FAIL_RATE_BUCKETS) break;
      }
      while (this.authFailBuckets.size >= MAX_AUTH_FAIL_RATE_BUCKETS) {
        const oldestKey = this.authFailBuckets.keys().next().value;
        if (oldestKey === undefined) break;
        this.authFailBuckets.delete(oldestKey);
      }
    }
    this.authFailBuckets.set(peerIp, { count: 1, resetAt: now + windowMs });
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, opts: { rejectUnknownPath?: boolean } = {}): boolean {
    const wsPath = this.opts.path ?? '/ws/node';
    socket.on('error', () => { if (!socket.destroyed) socket.destroy(); });
    let reqUrl: URL;
    try { reqUrl = new URL(req.url ?? '/', 'http://localhost'); } catch { writeHttpErr(socket, '400 Bad Request'); return true; }
    if (reqUrl.pathname !== wsPath) {
      if (opts.rejectUnknownPath !== false) { writeHttpErr(socket, '404 Not Found'); return true; }
      return false;
    }
    if (this.closed) {
      writeHttpErr(socket, '503 Service Unavailable');
      return true;
    }
    const peerIp = resolveUpgradePeerIp(req, this.opts.trustProxy);
    const rateLimit = this.checkAuthFailRateLimit(peerIp);
    if (rateLimit.blocked) {
      this.connections.reject();
      writeHttpErr(socket, '429 Too Many Requests', { 'Retry-After': String(rateLimit.retryAfterSec) });
      return true;
    }
    const maxConnections = this.resolveMaxConnections();
    if (this.allConns.size + this.pendingUpgrades >= maxConnections) {
      this.connections.reject();
      writeHttpErr(socket, '503 Service Unavailable', { 'Retry-After': '1' });
      return true;
    }
    const upgradeStartSeq = this.revocationSeq;
    const finishUpgrade = (authRes: AuthResult | undefined, wasPaused = false): void => {
      if (socket.destroyed || socket.readableEnded || !socket.writable || this.closed) {
        if (!socket.destroyed) { try { socket.destroy(); } catch { /* ignore */ } }
        return;
      }
      const parsedAuth = extractAuthScope(authRes);
      if (!parsedAuth.ok) {
        const { statusCode, statusText, headers } = parsedAuth.failure;
        if (statusCode === 401 || statusCode === 403) {
          this.connections.reject();
          this.recordAuthFailure(peerIp);
        }
        writeHttpErr(socket, `${statusCode} ${statusText}`, headers);
        return;
      }
      const authScope = parsedAuth.authScope;
      if (authScope?.allowedNodeId !== undefined && (this.revocationEpochByNode.get(authScope.allowedNodeId) ?? 0) > upgradeStartSeq) {
        this.connections.reject();
        this.recordAuthFailure(peerIp);
        writeHttpErr(socket, '401 Unauthorized', { 'X-Leaf-Auth-Reason': 'credential_revoked' });
        return;
      }
      if (this.allConns.size >= this.resolveMaxConnections()) {
        this.connections.reject();
        writeHttpErr(socket, '503 Service Unavailable', { 'Retry-After': '1' });
        return;
      }
      const conn = upgradeHttpToWebSocket(req, socket, head, {
        maxPayloadBytes: this.opts.maxPayloadBytes ?? DEFAULT_MAX_WS_PAYLOAD_BYTES,
        maxFragments: this.opts.maxFragments ?? DEFAULT_MAX_WS_FRAGMENTS,
      });
      if (conn) {
        this.attachConnection(conn, authScope, upgradeStartSeq);
        if (wasPaused && !socket.destroyed) socket.resume();
      }
    };

    if (this.authFn) {
      let authRes: AuthResult | Promise<AuthResult>;
      try { authRes = this.authFn(req); } catch { writeHttpErr(socket, '500 Internal Server Error'); return true; }
      if (authRes && typeof (authRes as Promise<AuthResult>).then === 'function') {
        socket.pause();
        this.pendingUpgrades += 1;
        let pendingReleased = false;
        const releasePending = () => {
          if (pendingReleased) return;
          pendingReleased = true;
          this.pendingUpgrades = Math.max(0, this.pendingUpgrades - 1);
        };
        void (authRes as Promise<AuthResult>).then(
          (resolved) => {
            releasePending();
            finishUpgrade(resolved, true);
          },
          () => {
            releasePending();
            if (!socket.destroyed && !this.closed) writeHttpErr(socket, '500 Internal Server Error');
            else if (!socket.destroyed) { try { socket.destroy(); } catch { /* ignore */ } }
          },
        );
        return true;
      }
      finishUpgrade(authRes as AuthResult);
      return true;
    }
    finishUpgrade(undefined);
    return true;
  }

  async listen(): Promise<{ host: string; port: number; url: string }> {
    this.closed = false;
    const host = this.opts.host ?? '127.0.0.1';
    const wsPath = this.opts.path ?? '/ws/node';
    if (this.httpServer) {
      const addr = this.httpServer.address();
      if (addr && typeof addr === 'object') return { host, port: addr.port, url: `ws://${host}:${addr.port}${wsPath}` };
    }
    const server = http.createServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain' });
      res.end('Upgrade Required');
    });
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head, { rejectUnknownPath: true });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.port ?? 0, host, () => { server.off('error', reject); resolve(); });
    });
    this.httpServer = server;
    const addr = server.address();
    if (!addr || typeof addr !== 'object') throw new Error('Failed to bind ControlPlaneWssServer');
    return { host, port: addr.port, url: `ws://${host}:${addr.port}${wsPath}` };
  }

  private reportInternalError(context: string, err: unknown): void {
    if (this.opts.onError) {
      try { this.opts.onError(context, err); } catch { /* ignore listener errors */ }
      return;
    }
    try {
      process.stderr.write(`${JSON.stringify({
        event: 'node.wss_server.internal_error', context,
        error: err instanceof Error ? err.message : String(err), ts: Date.now(),
      })}\n`);
    } catch { /* ignore stderr errors */ }
  }

  private invokeOnHelloAborted(nodeId: string, ownerConnId: string, closeReason?: string): void {
    const hook = this.opts.onHelloAborted;
    if (!hook) return;
    try {
      const res = hook({ nodeId, ownerConnId, ...(closeReason !== undefined ? { closeReason } : {}) });
      if (res && typeof (res as Promise<void>).catch === 'function') {
        void (res as Promise<void>).catch((err) => this.reportInternalError(`onHelloAborted:${nodeId}`, err));
      }
    } catch (err) {
      this.reportInternalError(`onHelloAborted:${nodeId}`, err);
    }
  }

  private trackNodeConn(nodeId: string, conn: TransportConnection): void {
    let set = this.connsByNode.get(nodeId);
    if (!set) { set = new Set(); this.connsByNode.set(nodeId, set); }
    set.add(conn);
  }

  private untrackNodeConn(nodeId: string, conn: TransportConnection): void {
    const set = this.connsByNode.get(nodeId);
    if (!set) return;
    set.delete(conn);
    if (set.size === 0) this.connsByNode.delete(nodeId);
  }

  attachConnection(conn: TransportConnection, authOrAllowedNodeId?: string | ConnectionAuthScope, authStartSeq?: number): void {
    const authScope: ConnectionAuthScope = typeof authOrAllowedNodeId === 'string'
      ? { allowedNodeId: authOrAllowedNodeId }
      : (authOrAllowedNodeId ?? {});
    const allowedNodeId = authScope.allowedNodeId;
    const connStartSeq = authStartSeq ?? this.revocationSeq;
    const ownerConnId = crypto.randomUUID();
    this.allConns.add(conn);
    this.connections.open();
    let disconnect: DisconnectReason | undefined;
    conn.onError(() => { disconnect ??= 'socket_error'; });
    this.connByOwnerId.set(ownerConnId, conn);
    if (allowedNodeId !== undefined) this.trackNodeConn(allowedNodeId, conn);
    let boundNodeId: string | null = null;
    let trackedHelloNodeId: string | null = null;
    let helloReceived = false;
    let closeFinalized = false;
    let observedCloseReason: string | undefined;
    let lastActivityAt = this.now();
    const hasAsyncHooks = Boolean(
      this.opts.onBeforeHelloAck ||
      this.opts.onHelloCommitted ||
      this.opts.onBeforeHeartbeatAck ||
      this.opts.verifyNodeActive,
    );
    const maxInboundQueueFrames =
      typeof this.opts.maxInboundQueueFrames === 'number' &&
      Number.isFinite(this.opts.maxInboundQueueFrames) &&
      this.opts.maxInboundQueueFrames >= 1
        ? Math.floor(this.opts.maxInboundQueueFrames)
        : DEFAULT_MAX_INBOUND_QUEUE_FRAMES;
    const maxInboundQueueBytes =
      typeof this.opts.maxInboundQueueBytes === 'number' &&
      Number.isFinite(this.opts.maxInboundQueueBytes) &&
      this.opts.maxInboundQueueBytes >= 1
        ? Math.floor(this.opts.maxInboundQueueBytes)
        : DEFAULT_MAX_INBOUND_QUEUE_BYTES;
    const highWaterFrames = Math.max(1, Math.ceil(maxInboundQueueFrames / 2));
    const highWaterBytes = Math.max(1, Math.ceil(maxInboundQueueBytes / 2));
    const lowWaterFrames = Math.floor(highWaterFrames / 2);
    const lowWaterBytes = Math.floor(highWaterBytes / 2);
    const inboundQueue: Array<{ raw: string; bytes: number }> = [];
    let inboundQueueHead = 0;
    let inboundQueueBytes = 0;
    let inFlightFrame = false;
    let inboundPaused = false;
    let queueOverflowed = false;
    let closeScheduled = false;

    const inboundQueueLength = (): number => inboundQueue.length - inboundQueueHead;
    const clearInboundQueue = (): void => {
      inboundQueue.length = 0;
      inboundQueueHead = 0;
      inboundQueueBytes = 0;
    };
    const dequeueInbound = (): { raw: string; bytes: number } => {
      const next = inboundQueue[inboundQueueHead]!;
      inboundQueue[inboundQueueHead] = undefined as unknown as { raw: string; bytes: number };
      inboundQueueHead += 1;
      inboundQueueBytes = Math.max(0, inboundQueueBytes - next.bytes);
      if (inboundQueueHead === inboundQueue.length) {
        inboundQueue.length = 0;
        inboundQueueHead = 0;
      } else if (inboundQueueHead >= 32 && inboundQueueHead * 2 >= inboundQueue.length) {
        inboundQueue.splice(0, inboundQueueHead);
        inboundQueueHead = 0;
      }
      return next;
    };
    const maybeResumeInbound = (): void => {
      if (
        inboundPaused &&
        !closeScheduled &&
        !queueOverflowed &&
        conn.isOpen() &&
        inboundQueueLength() <= lowWaterFrames &&
        inboundQueueBytes <= lowWaterBytes
      ) {
        inboundPaused = false;
        conn.resume?.();
      }
    };

    conn.onActivity?.(() => { lastActivityAt = this.now(); });

    let helloTimer: ReturnType<typeof setTimeout> | null = null;
    const clearHelloTimer = () => {
      if (helloTimer !== null) { clearTimeout(helloTimer); this.helloTimers.delete(helloTimer); helloTimer = null; }
    };
    let idleTimer: ReturnType<typeof setInterval> | null = null;
    const clearIdleTimer = () => {
      if (idleTimer !== null) { clearInterval(idleTimer); this.idleTimers.delete(idleTimer); idleTimer = null; }
    };
    const helloTimeoutMs = this.opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    if (Number.isFinite(helloTimeoutMs) && helloTimeoutMs > 0) {
      helloTimer = setTimeout(() => {
        if (helloTimer !== null) this.helloTimers.delete(helloTimer);
        helloTimer = null;
        if (!boundNodeId && !helloReceived && conn.isOpen()) {
          sendErr(conn, 'HELLO_TIMEOUT', 'Timed out waiting for node.hello', Date.now());
          conn.close(1008, 'hello_timeout');
        }
      }, helloTimeoutMs);
      helloTimer.unref?.();
      this.helloTimers.add(helloTimer);
    }
    const heartbeatMs = this.opts.heartbeatIntervalMs ?? 15_000;
    const idleTimeoutMs = this.opts.idleTimeoutMs ?? Math.round(2.5 * heartbeatMs);
    const stopWsPing = startWebSocketPings(conn, heartbeatMs, () => { disconnect = 'heartbeat_timeout'; conn.close(1001, 'ping_timeout'); });
    if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
      const checkIntervalMs = Math.max(
        10,
        this.opts.idleCheckIntervalMs ?? Math.min(Math.max(10, Math.floor(idleTimeoutMs / 4)), 5_000),
      );
      idleTimer = setInterval(() => {
        if (boundNodeId !== null && conn.isOpen() && this.now() - lastActivityAt > idleTimeoutMs) {
          clearIdleTimer();
          disconnect = 'heartbeat_timeout';
          conn.close(1001, 'heartbeat_timeout');
        }
      }, checkIntervalMs);
      idleTimer.unref?.();
      this.idleTimers.add(idleTimer);
    }

    const abortInFlightHello = (
      nodeId: string,
      notifyAborted: boolean,
      abortReason: string,
      closeCode?: number,
      closeReason?: string,
      errCode?: string,
      errMsg?: string,
    ): void => {
      stopWsPing();
      clearHelloTimer();
      clearIdleTimer();
      const willFinalizeDisconnect = boundNodeId !== null && this.activeConns.get(boundNodeId) === conn;
      if (closeCode !== undefined && conn.isOpen()) {
        if (errCode && errMsg) sendErr(conn, errCode, errMsg, Date.now());
        conn.close(closeCode, closeReason ?? abortReason);
      }
      if (notifyAborted && !willFinalizeDisconnect) {
        this.invokeOnHelloAborted(nodeId, ownerConnId, abortReason);
      }
    };

    const processFrame = async (raw: string): Promise<void> => {
      if (!conn.isOpen()) return;
      if (boundNodeId !== null && this.activeConns.get(boundNodeId) !== conn) return;

      let frame: NodeProtocolFrame;
      try { frame = decodeFrame(raw); } catch (err) {
        if (err instanceof ProtocolValidationError) {
          sendErr(conn, err.code, err.message);
          if (err.code === 'UNSUPPORTED_VERSION') {
            clearHelloTimer();
            clearIdleTimer();
            if (conn.isOpen()) conn.close(1008, 'unsupported_protocol_version');
          }
          return;
        }
        this.reportInternalError('decodeFrame', err);
        return sendErr(conn, 'INVALID_FRAME', 'Invalid protocol frame');
      }
      const now = Date.now();
      if (frame.type === 'node.hello') {
        if (allowedNodeId !== undefined && frame.nodeId !== allowedNodeId) {
          clearHelloTimer(); clearIdleTimer();
          sendErr(conn, 'NODE_ID_MISMATCH', 'Token does not match nodeId', now);
          return conn.close(1008, 'node_id_mismatch');
        }
        if (boundNodeId !== null && frame.nodeId !== boundNodeId) {
          sendErr(conn, 'NODE_ALREADY_BOUND', 'Cannot rebind socket to different nodeId', now);
          return conn.close(1008, 'node_already_bound');
        }
        const effectivePlacement: NodePlacement = frame.placement ?? 'server';
        if (authScope.allowedPlacement !== undefined && effectivePlacement !== authScope.allowedPlacement) {
          clearHelloTimer(); clearIdleTimer();
          sendErr(conn, 'PLACEMENT_MISMATCH', `Placement "${effectivePlacement}" is not allowed`, now);
          return conn.close(1008, 'placement_mismatch');
        }
        const effectiveCapabilities = frame.capabilities !== undefined
          ? sanitizePlatformCapabilities(
              trimAllowedCapabilities(frame.capabilities, authScope.allowedCapabilities),
              { platform: frame.os, arch: frame.arch },
            )
          : undefined;
        const effectiveFrame: NodeHelloFrame = {
          ...frame,
          placement: effectivePlacement,
          ...(effectiveCapabilities !== undefined ? { capabilities: effectiveCapabilities } : {}),
        };

        const nodeId = frame.nodeId;
        this.trackNodeConn(nodeId, conn);
        trackedHelloNodeId = nodeId;
        const isRevokedInFlight = (): boolean => this.closed || (this.revocationEpochByNode.get(nodeId) ?? 0) > connStartSeq;
        if (isRevokedInFlight()) {
          clearHelloTimer(); clearIdleTimer();
          if (conn.isOpen()) conn.close(1008, 'credential_revoked');
          return;
        }
        // A displaced client's retries must not change helloSeq or reach kernel
        // lease reconciliation while the replacement is still serving work.
        const owner = this.activeConns.get(nodeId);
        if (frame.onlyIfVacant && owner && owner !== conn && owner.isOpen()) {
          return abortInFlightHello(nodeId, false, 'superseded_by_reconnect', 1012, 'superseded_by_reconnect');
        }
        const sessionId = crypto.randomUUID();
        const nodeState = buildRegisteredNodeState(
          frame, ownerConnId, effectivePlacement, effectiveCapabilities, authScope, sessionId, now,
        );

        helloReceived = true;
        const helloSeq = (this.helloSeqByNode.get(nodeId) ?? 0) + 1;
        this.helloSeqByNode.delete(nodeId);
        this.helloSeqByNode.set(nodeId, helloSeq);
        this.pruneHelloSeqEntries();
        if (this.opts.verifyNodeActive) {
          let activeOk = false;
          try {
            activeOk = await this.opts.verifyNodeActive(nodeId, authScope);
          } catch (err) {
            this.reportInternalError(`verifyNodeActive:${nodeId}`, err);
            abortInFlightHello(nodeId, false, observedCloseReason ?? 'handshake_failed', 1011, 'handshake_failed', 'HANDSHAKE_FAILED', 'Handshake failed');
            return;
          }
          if (!activeOk || isRevokedInFlight() || !conn.isOpen()) {
            const abortReason = !activeOk
              ? (observedCloseReason ?? 'credential_revoked')
              : resolveHelloAbortReason(conn, isRevokedInFlight(), observedCloseReason);
            abortInFlightHello(nodeId, false, abortReason, 1008, 'credential_revoked');
            return;
          }
          if (this.helloSeqByNode.get(nodeId) !== helloSeq || (boundNodeId !== null && this.activeConns.get(boundNodeId) !== conn)) {
            abortInFlightHello(nodeId, false, observedCloseReason ?? 'superseded_by_reconnect', 1012, 'superseded_by_reconnect');
            return;
          }
        }
        let extraDirectives: LeaseReconcileDirective[] | void = undefined;
        let beforeHelloInvoked = false;
        if (this.opts.onBeforeHelloAck) {
          beforeHelloInvoked = true;
          try {
            extraDirectives = await this.opts.onBeforeHelloAck(cloneNode(nodeState), effectiveFrame, ownerConnId);
          } catch (err) {
            this.reportInternalError(`onBeforeHelloAck:${nodeId}`, err);
            abortInFlightHello(nodeId, true, observedCloseReason ?? 'handshake_failed', 1011, 'handshake_failed', 'HANDSHAKE_FAILED', 'Handshake failed');
            return;
          }
        }
        if (!conn.isOpen() || isRevokedInFlight()) {
          abortInFlightHello(nodeId, beforeHelloInvoked, resolveHelloAbortReason(conn, isRevokedInFlight(), observedCloseReason), 1008, 'credential_revoked');
          return;
        }
        if (this.helloSeqByNode.get(nodeId) !== helloSeq) {
          abortInFlightHello(nodeId, beforeHelloInvoked, observedCloseReason ?? 'superseded_by_reconnect', 1012, 'superseded_by_reconnect');
          return;
        }
        if (beforeHelloInvoked && this.opts.verifyNodeActive) {
          let activeOk = false;
          try {
            activeOk = await this.opts.verifyNodeActive(nodeId, authScope);
          } catch (err) {
            this.reportInternalError(`verifyNodeActive:${nodeId}`, err);
            abortInFlightHello(nodeId, true, observedCloseReason ?? 'handshake_failed', 1011, 'handshake_failed', 'HANDSHAKE_FAILED', 'Handshake failed');
            return;
          }
          if (!activeOk || isRevokedInFlight() || !conn.isOpen()) {
            const abortReason = !activeOk
              ? (observedCloseReason ?? 'credential_revoked')
              : resolveHelloAbortReason(conn, isRevokedInFlight(), observedCloseReason);
            abortInFlightHello(nodeId, true, abortReason, 1008, 'credential_revoked');
            return;
          }
        }
        if (this.helloSeqByNode.get(nodeId) !== helloSeq || (boundNodeId !== null && this.activeConns.get(boundNodeId) !== conn)) {
          abortInFlightHello(nodeId, beforeHelloInvoked, observedCloseReason ?? 'superseded_by_reconnect', 1012, 'superseded_by_reconnect');
          return;
        }

        clearHelloTimer();
        lastActivityAt = this.now();
        let commitNow = Date.now();
        nodeState.connectedAt = commitNow;
        nodeState.lastSeenAt = commitNow;
        boundNodeId = nodeId;
        this.connections.resume(nodeId, lastActivityAt);
        const prev = this.activeConns.get(boundNodeId);
        this.activeConns.set(boundNodeId, conn);
        this.activeOwnerConnByNode.set(boundNodeId, ownerConnId);
        if (authScope.allowedCapabilities !== undefined) {
          this.allowedCapabilitiesByNode.set(boundNodeId, [...authScope.allowedCapabilities]);
        } else {
          this.allowedCapabilitiesByNode.delete(boundNodeId);
        }
        if (prev && prev !== conn) {
          prev.close(1012, 'superseded_by_reconnect');
        }
        this.nodes.delete(boundNodeId);
        this.nodes.set(boundNodeId, nodeState);
        this.pruneDisconnectedNodes();

        let committedDirectives: LeaseReconcileDirective[] | void = undefined;
        if (this.opts.onHelloCommitted) {
          try {
            committedDirectives = await this.opts.onHelloCommitted(cloneNode(nodeState), effectiveFrame, ownerConnId);
          } catch (err) {
            this.reportInternalError(`onHelloCommitted:${nodeId}`, err);
            if (conn.isOpen()) {
              sendErr(conn, 'HANDSHAKE_FAILED', 'Handshake failed', Date.now());
              conn.close(1011, 'handshake_failed');
            }
            this.closeSchedulerByConn.get(conn)?.('handshake_failed');
            return;
          }
          if (!conn.isOpen() || isRevokedInFlight() || this.activeConns.get(boundNodeId) !== conn) {
            if (isRevokedInFlight() && conn.isOpen()) {
              conn.close(1008, 'credential_revoked');
            }
            return;
          }
          commitNow = Date.now();
          nodeState.lastSeenAt = commitNow;
        }

        const handshakeCompletingTurns = new Set<string>();
        for (const tok of frame.activeLeases) {
          if (tok.state === 'completing') handshakeCompletingTurns.add(tok.turnId);
        }
        this.expireReopenedGraceLeases(this.now());
        const combinedExtraDirectives =
          extraDirectives && committedDirectives
            ? mergeReconcileDirectives(extraDirectives, committedDirectives, handshakeCompletingTurns)
            : (committedDirectives ?? extraDirectives);
        const { mergedDirectives, missingTurnIds } = applyReconciledHandshakeLeases(
          this.leaseMachine,
          this.reopenedCompletingLeases,
          (ev) => this.emitReopenedLeaseTransition(ev),
          () => this.trimTerminalReopenedLeases(),
          boundNodeId,
          frame.activeLeases,
          combinedExtraDirectives,
          commitNow,
        );

        conn.send(encodeFrame({
          type: 'control.hello_ack', protocolVersion: PROTOCOL_VERSION, nodeId: boundNodeId, sessionId,
          heartbeatIntervalMs: heartbeatMs,
          graceDisconnectMs: this.leaseMachine.graceDisconnectMs,
          reconciledLeases: mergedDirectives,
          ...(this.opts.features !== undefined ? { features: [...this.opts.features] } : {}),
          ...(this.opts.appVersion !== undefined ? { appVersion: this.opts.appVersion } : {}),
          ts: commitNow,
        }));
        this.helloAckedConns.add(conn);
        if (missingTurnIds.length > 0) this.opts.onMissingTurns?.(boundNodeId, [...missingTurnIds]);
        this.opts.onNodeRegistered?.(cloneNode(nodeState), effectiveFrame);
        return;
      }

      if (!boundNodeId) return sendErr(conn, 'UNAUTHENTICATED', 'First frame must be node.hello', now);
      if (this.activeConns.get(boundNodeId) !== conn) return;

      if (frame.type === 'node.heartbeat') {
        if (frame.nodeId !== boundNodeId) return sendErr(conn, 'NODE_ID_MISMATCH', 'Heartbeat nodeId mismatch', now);
        const node = this.nodes.get(boundNodeId);
        if (!node) return;
        const effectiveCaps = frame.capabilities !== undefined
          ? sanitizePlatformCapabilities(
              trimAllowedCapabilities(frame.capabilities, authScope.allowedCapabilities),
              { platform: node.os, arch: node.arch },
            )
          : undefined;
        // Only runtime discovery facts can change in place. Build eligibility
        // and the remote-turn-policy requirement remain bound to the hello.
        const { features, ...heartbeat } = frame;
        const dynamic = (feature: string) => feature === GIT_SYNC_FEATURE || feature.startsWith('sandbox:');
        const effectiveFrame: NodeHeartbeatFrame = {
          ...heartbeat,
          ...(features && node.features?.includes('remote-turn-policy') ? {
            features: [...node.features.filter(f => !dynamic(f)), ...features.filter(dynamic)],
          } : {}),
          ...(effectiveCaps !== undefined ? { capabilities: effectiveCaps } : {}),
        };
        const candidateNode = buildCandidateHeartbeatNode(node, effectiveFrame, effectiveCaps, now);
        if (this.opts.onBeforeHeartbeatAck) {
          try {
            await this.opts.onBeforeHeartbeatAck(cloneNode(candidateNode), effectiveFrame);
          } catch (err) {
            this.reportInternalError(`onBeforeHeartbeatAck:${boundNodeId}`, err);
            if (conn.isOpen() && this.activeConns.get(boundNodeId) === conn) {
              sendErr(conn, 'HEARTBEAT_FAILED', 'Heartbeat failed', Date.now());
            }
            return;
          }
        }
        if (!conn.isOpen() || this.activeConns.get(boundNodeId) !== conn) return;
        const liveNode = this.nodes.get(boundNodeId);
        if (liveNode) applyHeartbeatToLiveNode(liveNode, effectiveFrame, effectiveCaps, Date.now());
        for (const tok of frame.activeLeases) {
          if (tok.state === 'completing') {
            this.leaseMachine.markCompleting(tok.turnId, boundNodeId, tok.leaseEpoch);
            const reopened = this.reopenedCompletingLeases.get(tok.turnId);
            if (reopened && reopened.nodeId === boundNodeId && reopened.leaseEpoch === tok.leaseEpoch && isActiveLeaseState(reopened.state)) {
              reopened.completing = true;
            }
          }
        }
        conn.send(encodeFrame({ type: 'control.heartbeat_ack', nodeId: boundNodeId, ts: Date.now() }));
        if (liveNode) this.opts.onNodeHeartbeat?.(cloneNode(liveNode), effectiveFrame);
      } else if (frame.type === 'turn.ack') {
        if (!frame.accepted && frame.reason !== 'already_running') {
          this.leaseMachine.cancelTurn(frame.turnId, `node_nack:${frame.reason ?? 'rejected'}`, frame.leaseEpoch, now, boundNodeId);
        }
        this.opts.onTurnAck?.(frame, boundNodeId);
      } else if (frame.type === 'turn.progress') {
        this.opts.onTurnProgress?.(frame, boundNodeId);
      } else if (frame.type === 'turn.complete') {
        const completeMeta = {
          ...(frame.outputSha256 !== undefined ? { outputSha256: frame.outputSha256 } : {}),
          ...(frame.sessionId !== undefined ? { sessionId: frame.sessionId } : {}),
          ...(frame.error !== undefined ? { error: frame.error } : {}),
        };
        const res = this.completeTurnWithReopenedFallback(
          frame.turnId,
          boundNodeId,
          frame.leaseEpoch,
          frame.outcome,
          now,
          completeMeta,
        );
        if (res.accepted) {
          this.opts.onTurnComplete?.(frame, boundNodeId);
          if (!conn.isOpen()) return;
          conn.send(encodeFrame({ type: 'turn.complete_ack', turnId: frame.turnId, leaseEpoch: frame.leaseEpoch, ts: now }));
        } else if (res.reason === 'already_terminal' && res.lease?.nodeId === boundNodeId &&
                   res.lease.leaseEpoch === frame.leaseEpoch && res.lease.outcome === frame.outcome &&
                   res.lease.outputSha256 === frame.outputSha256 && res.lease.error === frame.error) {
          conn.send(encodeFrame({ type: 'turn.complete_ack', turnId: frame.turnId, leaseEpoch: frame.leaseEpoch, ts: now }));
        } else {
          conn.send(encodeFrame({
            type: 'turn.complete_ack',
            turnId: frame.turnId,
            leaseEpoch: frame.leaseEpoch,
            accepted: false,
            reason: res.reason,
            ts: now,
          }));
        }
      }
    };

    const finalizeClose = (closeReason: string) => {
      if (closeFinalized) return;
      closeFinalized = true;
      clearHelloTimer();
      clearIdleTimer();
      this.allConns.delete(conn);
      this.closeSchedulerByConn.delete(conn);
      this.connByOwnerId.delete(ownerConnId);
      if (allowedNodeId !== undefined) this.untrackNodeConn(allowedNodeId, conn);
      if (trackedHelloNodeId !== null) this.untrackNodeConn(trackedHelloNodeId, conn);
      if (boundNodeId !== null) this.untrackNodeConn(boundNodeId, conn);
      if (
        trackedHelloNodeId !== null &&
        !this.connsByNode.has(trackedHelloNodeId) &&
        !this.activeConns.has(trackedHelloNodeId)
      ) {
        this.helloSeqByNode.delete(trackedHelloNodeId);
      }
      if (!boundNodeId || this.activeConns.get(boundNodeId) !== conn) return;
      this.activeConns.delete(boundNodeId);
      if (this.activeOwnerConnByNode.get(boundNodeId) === ownerConnId) {
        this.activeOwnerConnByNode.delete(boundNodeId);
      }
      if (!this.connsByNode.has(boundNodeId)) {
        this.helloSeqByNode.delete(boundNodeId);
      }
      const node = this.nodes.get(boundNodeId);
      if (node) {
        node.connected = false;
        node.status = 'offline';
        this.nodes.delete(boundNodeId);
        this.nodes.set(boundNodeId, node);
        this.pruneDisconnectedNodes();
      }
      const disconnectedAt = this.now();
      const affected = [
        ...this.leaseMachine.onNodeDisconnected(boundNodeId, disconnectedAt),
        ...this.onReopenedNodeDisconnected(boundNodeId, disconnectedAt),
      ];
      this.opts.onNodeDisconnected?.(boundNodeId, closeReason, ownerConnId, affected);
    };

    const handleFrameError = (err: unknown): void => {
      this.reportInternalError(boundNodeId ? `processFrame:${boundNodeId}` : 'processFrame', err);
      if (conn.isOpen()) sendErr(conn, 'INTERNAL_ERROR', 'Internal server error');
    };

    const scheduleClose = (closeReason: string): void => {
      clearHelloTimer();
      clearIdleTimer();
      clearInboundQueue();
      inboundPaused = false;
      if (observedCloseReason === undefined) observedCloseReason = closeReason;
      if (closeScheduled) return;
      closeScheduled = true;
      const current = boundNodeId && this.activeConns.get(boundNodeId) === conn;
      const reason = this.closed ? 'server_drain' : disconnect ??
        (boundNodeId && !current ? 'superseded' : closeReason === 'credential_revoked' ? 'auth_rejected' :
          !boundNodeId ? 'protocol_error' : 'client_abort');
      this.connections.close(reason, current ? boundNodeId! : undefined, this.now());
      const runFinalizeClose = (): void => {
        try {
          finalizeClose(closeReason);
        } catch (err) {
          this.reportInternalError(boundNodeId ? `finalizeClose:${boundNodeId}` : 'finalizeClose', err);
          finalizeClose(closeReason);
        }
      };
      if (!hasAsyncHooks) {
        runFinalizeClose();
        return;
      }
      queueMicrotask(runFinalizeClose);
    };
    this.closeSchedulerByConn.set(conn, scheduleClose);

    const handleInboundQueueOverflow = (): void => {
      if (queueOverflowed) return;
      queueOverflowed = true;
      disconnect ??= 'backpressure';
      clearInboundQueue();
      inboundPaused = true;
      conn.pause?.();
      if (conn.isOpen()) {
        sendErr(conn, 'INBOUND_QUEUE_OVERFLOW', 'Inbound WebSocket frame queue limit exceeded', Date.now());
        try {
          conn.close(1008, 'inbound_queue_overflow');
        } catch (err) {
          this.reportInternalError(boundNodeId ? `inboundOverflow:${boundNodeId}` : 'inboundOverflow', err);
        }
      }
      scheduleClose('inbound_queue_overflow');
    };

    const runOneFrame = (raw: string): void => {
      inFlightFrame = true;
      maybeResumeInbound();
      if (closeScheduled || queueOverflowed || !conn.isOpen()) {
        inFlightFrame = false;
        clearInboundQueue();
        inboundPaused = false;
        return;
      }
      void processFrame(raw)
        .catch(handleFrameError)
        .finally(() => {
          inFlightFrame = false;
          if (closeScheduled || queueOverflowed || !conn.isOpen()) {
            clearInboundQueue();
            inboundPaused = false;
            return;
          }
          if (inboundQueueHead < inboundQueue.length) {
            const next = dequeueInbound();
            runOneFrame(next.raw);
            return;
          }
          maybeResumeInbound();
        });
    };

    conn.onMessage((raw) => {
      if (closeScheduled || queueOverflowed || !conn.isOpen()) return;
      lastActivityAt = this.now();
      if (!hasAsyncHooks) {
        void processFrame(raw).catch(handleFrameError);
        return;
      }
      if (!inFlightFrame) {
        runOneFrame(raw);
        return;
      }
      const frameBytes = Buffer.byteLength(raw, 'utf8');
      if (inboundQueueLength() >= maxInboundQueueFrames || inboundQueueBytes + frameBytes > maxInboundQueueBytes) {
        handleInboundQueueOverflow();
        return;
      }
      inboundQueue.push({ raw, bytes: frameBytes });
      inboundQueueBytes += frameBytes;
      if (!inboundPaused && (inboundQueueLength() >= highWaterFrames || inboundQueueBytes >= highWaterBytes)) {
        inboundPaused = true;
        conn.pause?.();
      }
    });

    conn.onClose((code, reason) => {
      stopWsPing();
      if (reason === 'write_backpressure_exceeded' || reason === 'write_drain_timeout' || reason === 'inbound_queue_overflow') {
        disconnect ??= 'backpressure';
      } else if (code === 1006) disconnect ??= 'socket_error';
      else if (code === 1011) disconnect ??= 'server_error';
      scheduleClose(reason || 'transport_closed');
    });
  }

  private clearReopenedGraceTimer(turnId: string): void {
    const timer = this.reopenedGraceTimers.get(turnId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.reopenedGraceTimers.delete(turnId);
    }
  }

  private armReopenedGraceTimer(rec: TurnLeaseRecord): void {
    this.clearReopenedGraceTimer(rec.turnId);
    if (rec.state !== 'grace_disconnected' || rec.graceExpiresAt === null) return;
    const leaseEpoch = rec.leaseEpoch;
    const delayMs = Math.max(1, rec.graceExpiresAt - this.now());
    const timer = setTimeout(() => {
      this.reopenedGraceTimers.delete(rec.turnId);
      const current = this.reopenedCompletingLeases.get(rec.turnId);
      if (!current || current.leaseEpoch !== leaseEpoch || current.state !== 'grace_disconnected') return;
      const expiresAt = current.graceExpiresAt ?? this.now();
      this.expireReopenedGraceLeases(Math.max(this.now(), expiresAt));
    }, delayMs);
    timer.unref?.();
    this.reopenedGraceTimers.set(rec.turnId, timer);
  }

  private expireReopenedGraceLeases(ts: number): TurnLeaseRecord[] {
    const out: TurnLeaseRecord[] = [];
    for (const [turnId, rec] of this.reopenedCompletingLeases.entries()) {
      if (rec.state !== 'grace_disconnected' || rec.graceExpiresAt === null || ts < rec.graceExpiresAt) continue;
      this.clearReopenedGraceTimer(turnId);
      const from = rec.state;
      rec.state = 'cancelled';
      rec.updatedAt = ts;
      rec.completedAt = ts;
      rec.disconnectedAt = null;
      rec.graceExpiresAt = null;
      rec.outcome = 'cancelled';
      rec.cancelReason = 'grace_expired';
      const snapshot = { ...rec };
      this.emitReopenedLeaseTransition({
        turnId: rec.turnId,
        nodeId: rec.nodeId,
        leaseEpoch: rec.leaseEpoch,
        from,
        to: 'cancelled',
        reason: 'grace_expired',
        ts,
      });
      this.reopenedCompletingLeases.delete(turnId);
      out.push(snapshot);
    }
    return out;
  }

  /** Advance both lease ledgers using one clock value. */
  advanceTime(now?: number): TurnLeaseRecord[] {
    const ts = now ?? this.now();
    return [...this.leaseMachine.advanceTime(ts), ...this.expireReopenedGraceLeases(ts)];
  }

  /** Purge all lease records from the previous workspace epoch. */
  resetLeaseState(_reason = 'workspace_epoch_changed'): void {
    for (const turnId of this.reopenedGraceTimers.keys()) this.clearReopenedGraceTimer(turnId);
    this.reopenedCompletingLeases.clear();
    this.leaseMachine.reset();
  }

  dispatchTurn(req: DispatchTurnRequest): DispatchTurnResult {
    this.expireReopenedGraceLeases(this.now());
    if (!validateDispatchTurnInput(req)) return { ok: false, reason: 'invalid_input' };
    const reopened = this.reopenedCompletingLeases.get(req.turnId);
    if (reopened) {
      const base = this.leaseMachine.getLease(req.turnId);
      if (!base || base.leaseEpoch <= reopened.leaseEpoch) {
        if (isActiveLeaseState(reopened.state)) return { ok: false, reason: 'already_active', lease: { ...reopened } };
        if (reopened.state === 'completed') return { ok: false, reason: 'already_completed', lease: { ...reopened } };
      }
    }
    const conn = this.activeConns.get(req.nodeId);
    if (!conn || !conn.isOpen() || !this.helloAckedConns.has(conn)) {
      const ex = this.getTurnLease(req.turnId);
      if (ex && (ex.state === 'grace_disconnected' || ex.state === 'waiting_node')) return { ok: false, reason: 'already_active', lease: ex };
      return { ok: false, reason: 'node_not_connected' };
    }
    const ts = Date.now();
    // Validate & encode BEFORE committing lease state so rejected frames never leak a stuck active lease.
    encodeFrame(buildTurnAssignFrame(req, 1, ts));
    const assigned = this.leaseMachine.assignTurn(req.turnId, req.nodeId, ts, req.leaseEpoch, req);
    if (!assigned.ok) return assigned;
    this.reopenedCompletingLeases.delete(req.turnId);
    const encoded = encodeFrame(buildTurnAssignFrame(req, assigned.lease.leaseEpoch, ts));
    try {
      conn.send(encoded);
    } catch (err) {
      this.leaseMachine.cancelTurn(req.turnId, 'dispatch_send_failed', assigned.lease.leaseEpoch, Date.now(), req.nodeId);
      throw err;
    }
    return { ok: true, lease: assigned.lease };
  }

  private teardownFailedConn(conn: TransportConnection, nodeId: string, reason: string): void {
    if (conn.isOpen() && typeof conn.destroy === 'function') {
      try { conn.destroy(reason); } catch (err) { this.reportInternalError(`teardownConn.destroy:${nodeId}`, err); }
    }
    if (conn.isOpen()) {
      try { conn.close(1011, reason); } catch (err) { this.reportInternalError(`teardownConn.close:${nodeId}`, err); }
    }
    this.closeSchedulerByConn.get(conn)?.(reason);
  }

  cancelTurn(turnId: string, reason: string): CancelTurnResult {
    this.expireReopenedGraceLeases(this.now());
    const reopened = this.reopenedCompletingLeases.get(turnId);
    const base = this.leaseMachine.getLease(turnId);
    const res =
      reopened && (!base || base.leaseEpoch <= reopened.leaseEpoch)
        ? this.cancelReopenedTurn(reopened, reason, Date.now())
        : this.leaseMachine.cancelTurn(turnId, reason, undefined, Date.now());
    if (res.cancelled) {
      const conn = this.activeConns.get(res.lease.nodeId);
      if (conn?.isOpen()) {
        const encoded = encodeFrame({
          type: 'turn.cancel',
          turnId,
          leaseEpoch: res.lease.leaseEpoch,
          reason,
          ts: Date.now(),
        });
        try {
          conn.send(encoded);
        } catch (err) {
          this.reportInternalError(`cancelTurn:${res.lease.nodeId}:${turnId}`, err);
          this.teardownFailedConn(conn, res.lease.nodeId, 'cancel_send_failed');
        }
      }
    }
    return res;
  }

  cleanupWorkspace(nodeId: string, req: { actorId: string; issueId?: string; reason?: string }): boolean {
    const cleanActorId = typeof req.actorId === 'string' ? req.actorId.trim() : '';
    if (!cleanActorId) return false;
    const conn = this.activeConns.get(nodeId);
    if (!conn?.isOpen() || !this.helloAckedConns.has(conn)) return false;
    const cleanIssueId = typeof req.issueId === 'string' && req.issueId.trim() ? req.issueId.trim() : undefined;
    const cleanReason = typeof req.reason === 'string' && req.reason.trim() ? req.reason.trim() : undefined;
    const encoded = encodeFrame({
      type: 'workspace.cleanup',
      actorId: cleanActorId,
      ...(cleanIssueId ? { issueId: cleanIssueId } : {}),
      ...(cleanReason ? { reason: cleanReason } : {}),
      ts: Date.now(),
    });
    try {
      conn.send(encoded);
      return true;
    } catch (err) {
      this.reportInternalError(`cleanupWorkspace:${nodeId}:${cleanActorId}`, err);
      return false;
    }
  }

  disconnectNodeConn(nodeId: string, ownerConnId: string, reason = 'node_offline', code = 1012): boolean {
    const target = this.connByOwnerId.get(ownerConnId);
    if (!target || (!this.connsByNode.get(nodeId)?.has(target) && this.activeConns.get(nodeId) !== target)) return false;
    target.close(code, reason);
    return true;
  }

  disconnectNode(nodeId: string, reason = 'revoked'): boolean {
    this.revocationSeq += 1;
    this.revocationEpochByNode.delete(nodeId);
    this.revocationEpochByNode.set(nodeId, this.revocationSeq);
    this.pruneRevocationEpochs();
    const targets = new Set<TransportConnection>();
    const tracked = this.connsByNode.get(nodeId);
    if (tracked) for (const c of tracked) targets.add(c);
    const active = this.activeConns.get(nodeId);
    if (active) targets.add(active);
    if (targets.size === 0) return false;
    for (const c of targets) {
      try {
        c.close(1008, reason);
      } catch (err) {
        this.reportInternalError(`disconnectNode:${nodeId}`, err);
        this.closeSchedulerByConn.get(c)?.(reason);
      }
    }
    return true;
  }

  connectedNodeIds(): string[] {
    const out: string[] = [];
    for (const [nodeId, conn] of this.activeConns.entries()) {
      if (conn.isOpen() && this.helloAckedConns.has(conn)) out.push(nodeId);
    }
    return out;
  }
  getActiveOwnerConnId(nodeId: string): string | null {
    const conn = this.activeConns.get(nodeId);
    if (!conn || !conn.isOpen()) return null;
    return this.activeOwnerConnByNode.get(nodeId) ?? null;
  }
  getLiveNode(nodeId: string): RegisteredNodeState | null {
    const conn = this.activeConns.get(nodeId);
    if (!conn || !conn.isOpen()) return null;
    const n = this.nodes.get(nodeId);
    return n && n.connected ? cloneNode(n) : null;
  }
  getNode(nodeId: string): RegisteredNodeState | null { const n = this.nodes.get(nodeId); return n ? cloneNode(n) : null; }
  listNodes(): RegisteredNodeState[] { return [...this.nodes.values()].map(cloneNode); }
  getTurnLease(turnId: string): TurnLeaseRecord | null {
    this.expireReopenedGraceLeases(this.now());
    const reopened = this.reopenedCompletingLeases.get(turnId);
    const base = this.leaseMachine.getLease(turnId);
    if (reopened && (!base || base.leaseEpoch <= reopened.leaseEpoch)) {
      return { ...reopened };
    }
    return base;
  }
  onReopenedLeaseTransition(listener: (event: LeaseTransitionEvent) => void): () => void {
    this.reopenedLeaseListeners.add(listener);
    return () => { this.reopenedLeaseListeners.delete(listener); };
  }
  listReopenedActiveLeases(nodeId?: string): TurnLeaseRecord[] {
    this.expireReopenedGraceLeases(this.now());
    const out: TurnLeaseRecord[] = [];
    for (const rec of this.reopenedCompletingLeases.values()) {
      if (!isActiveLeaseState(rec.state)) continue;
      if (nodeId !== undefined && rec.nodeId !== nodeId) continue;
      out.push({ ...rec });
    }
    return out;
  }

  private emitReopenedLeaseTransition(ev: LeaseTransitionEvent): void {
    for (const fn of this.reopenedLeaseListeners) fn(ev);
  }

  private pruneDisconnectedNodes(): void {
    let disconnectedCount = 0;
    for (const [id, node] of this.nodes) {
      if (!node.connected && !this.activeConns.has(id)) disconnectedCount += 1;
    }
    if (disconnectedCount <= MAX_DISCONNECTED_NODE_TOMBSTONES) return;
    for (const [id, node] of this.nodes) {
      if (disconnectedCount <= MAX_DISCONNECTED_NODE_TOMBSTONES) break;
      if (node.connected || this.activeConns.has(id) || this.connsByNode.has(id)) continue;
      this.nodes.delete(id);
      disconnectedCount -= 1;
    }
  }

  private pruneHelloSeqEntries(): void {
    if (this.helloSeqByNode.size <= MAX_HELLO_SEQ_ENTRIES) return;
    for (const id of this.helloSeqByNode.keys()) {
      if (this.helloSeqByNode.size <= MAX_HELLO_SEQ_ENTRIES) break;
      if (this.activeConns.has(id) || this.connsByNode.has(id)) continue;
      this.helloSeqByNode.delete(id);
    }
  }

  private pruneRevocationEpochs(): void {
    if (this.revocationEpochByNode.size <= MAX_REVOCATION_EPOCH_ENTRIES) return;
    for (const id of this.revocationEpochByNode.keys()) {
      if (this.revocationEpochByNode.size <= MAX_REVOCATION_EPOCH_ENTRIES) break;
      if (this.activeConns.has(id) || this.connsByNode.has(id)) continue;
      this.revocationEpochByNode.delete(id);
    }
  }

  private trimTerminalReopenedLeases(): void {
    const maxTerminal = 10_000;
    if (this.reopenedCompletingLeases.size <= maxTerminal) return;
    for (const [turnId, rec] of this.reopenedCompletingLeases.entries()) {
      if (this.reopenedCompletingLeases.size <= maxTerminal) break;
      if (!isActiveLeaseState(rec.state)) this.reopenedCompletingLeases.delete(turnId);
    }
  }

  private completeTurnWithReopenedFallback(
    turnId: string,
    nodeId: string,
    leaseEpoch: number,
    outcome: 'ok' | 'error' | 'cancelled',
    ts: number,
    meta?: CompleteTurnMeta,
  ): CompleteTurnResult {
    this.expireReopenedGraceLeases(ts);
    const reopened = this.reopenedCompletingLeases.get(turnId);
    const base = this.leaseMachine.getLease(turnId);
    if (!reopened || (base && base.leaseEpoch > reopened.leaseEpoch)) {
      return this.leaseMachine.completeTurn(turnId, nodeId, leaseEpoch, outcome, ts, meta);
    }
    if (reopened.nodeId !== nodeId) return { accepted: false, reason: 'node_mismatch', lease: { ...reopened } };
    if (reopened.leaseEpoch !== leaseEpoch) return { accepted: false, reason: 'stale_epoch', lease: { ...reopened } };
    if (!isActiveLeaseState(reopened.state)) return { accepted: false, reason: 'already_terminal', lease: { ...reopened } };
    const from = reopened.state;
    const nextState = outcome === 'cancelled' ? 'cancelled' : 'completed';
    const validOutputSha =
      typeof meta?.outputSha256 === 'string' && SHA256_HEX_RE.test(meta.outputSha256)
        ? meta.outputSha256
        : undefined;
    const validSessionId =
      typeof meta?.sessionId === 'string' && meta.sessionId.trim().length > 0 && meta.sessionId.trim().length <= 256
        ? meta.sessionId.trim()
        : undefined;
    const validError =
      typeof meta?.error === 'string' && meta.error.trim().length > 0
        ? meta.error
        : undefined;
    this.clearReopenedGraceTimer(turnId);
    reopened.state = nextState;
    reopened.updatedAt = ts;
    reopened.completedAt = ts;
    reopened.disconnectedAt = null;
    reopened.graceExpiresAt = null;
    reopened.outcome = outcome;
    if (validOutputSha !== undefined) reopened.outputSha256 = validOutputSha;
    if (validSessionId !== undefined) reopened.sessionId = validSessionId;
    if (validError !== undefined) reopened.error = validError;
    this.trimTerminalReopenedLeases();
    this.emitReopenedLeaseTransition({
      turnId: reopened.turnId,
      nodeId: reopened.nodeId,
      leaseEpoch: reopened.leaseEpoch,
      from,
      to: nextState,
      reason: `turn_complete_${outcome}`,
      ts,
      ...(validOutputSha !== undefined ? { outputSha256: validOutputSha } : {}),
      ...(validSessionId !== undefined ? { sessionId: validSessionId } : {}),
      ...(validError !== undefined ? { error: validError } : {}),
    });
    return { accepted: true, lease: { ...reopened } };
  }

  private cancelReopenedTurn(reopened: TurnLeaseRecord, reason: string, ts: number): CancelTurnResult {
    if (!isActiveLeaseState(reopened.state)) {
      return { cancelled: false, reason: 'already_terminal', lease: { ...reopened } };
    }
    const from = reopened.state;
    this.clearReopenedGraceTimer(reopened.turnId);
    reopened.state = 'cancelled';
    reopened.updatedAt = ts;
    reopened.completedAt = ts;
    reopened.disconnectedAt = null;
    reopened.graceExpiresAt = null;
    reopened.outcome = 'cancelled';
    reopened.cancelReason = reason;
    this.trimTerminalReopenedLeases();
    this.emitReopenedLeaseTransition({
      turnId: reopened.turnId,
      nodeId: reopened.nodeId,
      leaseEpoch: reopened.leaseEpoch,
      from,
      to: 'cancelled',
      reason,
      ts,
    });
    return { cancelled: true, lease: { ...reopened } };
  }

  private onReopenedNodeDisconnected(nodeId: string, ts: number): TurnLeaseRecord[] {
    this.expireReopenedGraceLeases(ts);
    const out: TurnLeaseRecord[] = [];
    for (const rec of this.reopenedCompletingLeases.values()) {
      if (rec.nodeId !== nodeId || rec.state !== 'connected') continue;
      rec.state = 'grace_disconnected';
      rec.updatedAt = ts;
      rec.disconnectedAt = ts;
      rec.graceExpiresAt = ts + this.leaseMachine.graceDisconnectMs;
      this.armReopenedGraceTimer(rec);
      this.emitReopenedLeaseTransition({
        turnId: rec.turnId,
        nodeId,
        leaseEpoch: rec.leaseEpoch,
        from: 'connected',
        to: 'grace_disconnected',
        reason: 'transport_disconnected',
        ts,
      });
      out.push({ ...rec });
    }
    return out;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.helloTimers) clearTimeout(t);
    this.helloTimers.clear();
    for (const t of this.idleTimers) clearInterval(t);
    this.idleTimers.clear();
    for (const t of this.reopenedGraceTimers.values()) clearTimeout(t);
    this.reopenedGraceTimers.clear();
    for (const c of [...this.allConns]) {
      if (c instanceof Rfc6455ServerConnection) c.destroy('server_shutdown'); else c.close(1001, 'server_shutdown');
    }
    this.allConns.clear(); this.pendingUpgrades = 0; this.authFailBuckets.clear(); this.closeSchedulerByConn.clear(); this.activeConns.clear(); this.activeOwnerConnByNode.clear(); this.allowedCapabilitiesByNode.clear(); this.connByOwnerId.clear(); this.connsByNode.clear(); this.helloSeqByNode.clear(); this.revocationEpochByNode.clear();
    this.reopenedCompletingLeases.clear(); this.reopenedLeaseListeners.clear();
    if (this.ownsLeaseMachine) this.leaseMachine.dispose();
    if (this.httpServer) {
      const srv = this.httpServer; this.httpServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}

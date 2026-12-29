// Types and pure protocol frame / health / manifest / reconnect helpers for LeafNodeClient.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCurrentReleaseSha } from '../../platform/src/index.ts';
import {
  sanitizeOutboundManifestSummary,
  sanitizeTurnCompletePayload,
} from './guardrails/outbound-redaction-guard.ts';
import {
  PROTOCOL_VERSION,
  TURN_BUSY_REASON,
  encodeFrame,
  type ActiveLeaseToken,
  type ControlHelloAckFrame,
  type LeaseReconcileDirective,
  type NodeHeartbeatFrame,
  type NodeHelloFrame,
  type NodePlacement,
  type NodeRuntimeCapability,
  type NodeStatus,
  type NodeTransportMode,
  type RuntimeCapability,
  type TurnAssignFrame,
  type TurnCompleteFrame,
  type TurnTelemetry,
  type WorkspaceCleanupFrame,
} from './protocol.ts';

const TERMINAL_COMPLETION_REASONS = new Set([
  'unknown_turn', 'stale_epoch', 'node_mismatch', 'lease_expired', 'already_terminal', 'already_completed', 'already_cancelled',
]);

export function isTerminalCompletionReason(reason: unknown): boolean {
  if (typeof reason !== 'string') return false;
  const norm = reason.trim().toLowerCase();
  return TERMINAL_COMPLETION_REASONS.has(norm) || norm.startsWith('already_');
}

export interface TurnExecutionOutcome {
  /** Local upload dependencies, never included in the wire frame. */
  artifactDigests?: string[];
  /** Optional local-only sha256 -> relative path map for upload diagnostics, never sent on the wire. */
  artifactPaths?: Readonly<Record<string, string>>;
  outcome: 'ok' | 'error' | 'cancelled' | 'busy';
  outputSha256?: string;
  sessionId?: string;
  error?: string;
  telemetry?: TurnTelemetry;
}

export interface FlushHeartbeatOptions {
  includeManifest?: boolean;
  debounceMs?: number;
  immediate?: boolean;
  status?: 'online' | 'draining';
  drainReason?: string;
  timeoutMs?: number;
}

export interface LeafNodeClientOptions {
  nodeId: string;
  url: string;
  authToken?: string;
  privateKeyPem?: string;
  headers?: Record<string, string>;
  os?: string;
  arch?: string;
  runtimes?: readonly RuntimeCapability[];
  getRuntimes?: () => readonly NodeRuntimeCapability[];
  /** Prepare the runtime snapshot before opening a transport, including reconnects. */
  beforeConnect?: (reconnectAttempt: number) => Promise<void>;
  /** Start background discovery without blocking lease heartbeats. */
  onPeriodicHeartbeat?: () => void;
  getFeatures?: () => readonly string[];
  status?: NodeStatus;
  placement?: NodePlacement;
  capabilities?: readonly string[];
  transportMode?: NodeTransportMode;
  manifestRev?: number;
  capabilityManifest?: Record<string, unknown>;
  features?: readonly string[];
  appVersion?: string;
  nodeSha?: string;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  heartbeatIntervalMs?: number;
  handshakeTimeoutMs?: number;
  watchdogIntervalMs?: number;
  now?: () => number;
  onTurn: (turn: TurnAssignFrame, signal: AbortSignal) => Promise<TurnExecutionOutcome>;
  onConnected?: (ack: ControlHelloAckFrame) => void;
  onConnectError?: (reason: string) => void;
  onDisconnected?: (reason: string, retryDelayMs?: number) => void;
  onReconcileDirective?: (directive: LeaseReconcileDirective) => void;
  onWorkspaceCleanup?: (frame: WorkspaceCleanupFrame) => void | Promise<void>;
}

export interface ActiveLocalTurn {
  turnId: string;
  leaseEpoch: number;
  agentType: string;
  abortController: AbortController;
  slotReleased: boolean;
  pendingReleased: boolean;
  staleCancelled: boolean;
}

export interface ConnectWaiter {
  resolve: (ack: ControlHelloAckFrame) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface HeartbeatWaiter {
  targetSeq: number;
  resolve: (acked: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function cloneRuntimeCapability(
  r: RuntimeCapability,
  availableConcurrency?: number,
): RuntimeCapability {
  return {
    ...r,
    ...(r.models !== undefined ? { models: [...r.models] } : {}),
    ...(r.sandboxModes !== undefined ? { sandboxModes: [...r.sandboxModes] } : {}),
    ...(availableConcurrency !== undefined ? { availableConcurrency } : {}),
  };
}

export function applyDegradedRuntimeHealth(
  r: RuntimeCapability,
  degraded: boolean,
  degradedCapabilities: ReadonlySet<string>,
): RuntimeCapability {
  if (!degraded || r.health === 'unavailable') return r;
  const hit =
    degradedCapabilities.size === 0 ||
    degradedCapabilities.has(r.agentType) ||
    degradedCapabilities.has(`cli:${r.agentType}`) ||
    degradedCapabilities.has(`cli-auth:${r.agentType}`);
  return hit ? { ...r, health: 'degraded' } : r;
}

export function buildEffectiveManifest(opts: {
  source: Record<string, unknown> | undefined;
  degraded: boolean;
  degradedReason: string | undefined;
  degradedCapabilities: ReadonlySet<string>;
  emitEmptyOnClear?: boolean;
}): Record<string, unknown> | undefined {
  if (opts.source === undefined && !opts.degraded) {
    return opts.emitEmptyOnClear ? {} : undefined;
  }
  const base: Record<string, unknown> = opts.source !== undefined ? structuredClone(opts.source) : {};
  if (opts.degraded) {
    base.degraded = true;
    if (opts.degradedReason !== undefined) base.degradedReason = opts.degradedReason;
    if (opts.degradedCapabilities.size > 0) base.degradedCapabilities = [...opts.degradedCapabilities].sort();
  } else {
    delete base.degraded;
    delete base.degradedReason;
    delete base.degradedCapabilities;
  }
  return sanitizeOutboundManifestSummary(base);
}

export function buildHelloFrame(opts: {
  nodeId: string;
  onlyIfVacant?: boolean;
  os?: string;
  arch?: string;
  runtimes: RuntimeCapability[];
  activeLeases: ActiveLeaseToken[];
  effectiveStatus?: NodeStatus;
  placement?: NodePlacement;
  capabilities?: readonly string[];
  transportMode?: NodeTransportMode;
  manifestRev?: number;
  effectiveManifest?: Record<string, unknown>;
  features?: readonly string[];
  appVersion?: string;
  nodeSha?: string;
}): NodeHelloFrame {
  return {
    type: 'node.hello',
    protocolVersion: PROTOCOL_VERSION,
    ...(opts.onlyIfVacant ? { onlyIfVacant: true } : {}),
    nodeId: opts.nodeId,
    os: opts.os ?? process.platform,
    arch: opts.arch ?? process.arch,
    runtimes: opts.runtimes,
    activeLeases: opts.activeLeases,
    ...(opts.effectiveStatus !== undefined ? { status: opts.effectiveStatus } : {}),
    ...(opts.placement !== undefined ? { placement: opts.placement } : {}),
    ...(opts.capabilities !== undefined ? { capabilities: [...opts.capabilities] } : {}),
    ...(opts.transportMode !== undefined ? { transportMode: opts.transportMode } : {}),
    ...(opts.manifestRev !== undefined ? { manifestRev: opts.manifestRev } : {}),
    ...(opts.effectiveManifest !== undefined ? { capabilityManifest: opts.effectiveManifest } : {}),
    ...(opts.features !== undefined ? { features: [...opts.features] } : {}),
    ...(opts.appVersion !== undefined ? { appVersion: opts.appVersion } : {}),
    ...(opts.nodeSha !== undefined ? { nodeSha: opts.nodeSha } : {}),
    ts: Date.now(),
  };
}

let cachedNodePackageVersion: string | null | undefined;
function readNodePackageVersion(): string | undefined {
  if (cachedNodePackageVersion !== undefined) return cachedNodePackageVersion ?? undefined;
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    for (const rel of ['../../../package.json', '../../../../package.json', '../package.json']) {
      const pkgPath = path.resolve(dir, rel);
      if (!existsSync(pkgPath)) continue;
      const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        cachedNodePackageVersion = parsed.version.trim();
        return cachedNodePackageVersion;
      }
    }
  } catch {
    // ignore
  }
  cachedNodePackageVersion = null;
  return undefined;
}

export function resolveNodeBuildIdentity(
  opts: { readonly appVersion?: string; readonly nodeSha?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
  fallbackAppVersion?: string,
): { appVersion?: string; nodeSha?: string } {
  const nonEmpty = (v: unknown): string | undefined =>
    typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
  const rawBuildId = nonEmpty(env.LEAF_BUILD_ID);
  const plusMatch = rawBuildId ? /^(\d+\.\d+\.\d+(?:-[^+]+)?)\+([A-Za-z0-9._-]+)$/.exec(rawBuildId) : null;

  const appVersion =
    nonEmpty(opts.appVersion) ??
    nonEmpty(env.LEAF_APP_VERSION) ??
    plusMatch?.[1] ??
    nonEmpty(fallbackAppVersion) ??
    readNodePackageVersion();

  const nodeSha =
    nonEmpty(opts.nodeSha) ??
    nonEmpty(env.LEAF_NODE_SHA) ??
    nonEmpty(env.LEAF_DESKTOP_BUILD_SHA) ??
    plusMatch?.[2] ??
    resolveCurrentReleaseSha(env);

  return {
    ...(appVersion !== undefined ? { appVersion } : {}),
    ...(nodeSha !== undefined ? { nodeSha } : {}),
  };
}

export function buildHeartbeatFrame(opts: {
  nodeId: string;
  runtimes: RuntimeCapability[];
  activeLeases: ActiveLeaseToken[];
  status?: NodeStatus;
  drainReason?: string;
  capabilities?: readonly string[];
  features?: readonly string[];
  manifestRev?: number;
  capabilityManifest?: Record<string, unknown>;
}): NodeHeartbeatFrame {
  return {
    type: 'node.heartbeat',
    nodeId: opts.nodeId,
    runtimes: opts.runtimes,
    activeLeases: opts.activeLeases,
    ...(opts.status !== undefined ? { status: opts.status } : {}),
    ...(opts.drainReason !== undefined ? { drainReason: opts.drainReason } : {}),
    ...(opts.capabilities !== undefined ? { capabilities: [...opts.capabilities] } : {}),
    ...(opts.features !== undefined ? { features: [...opts.features] } : {}),
    ...(opts.manifestRev !== undefined ? { manifestRev: opts.manifestRev } : {}),
    ...(opts.capabilityManifest !== undefined ? { capabilityManifest: opts.capabilityManifest } : {}),
    ts: Date.now(),
  };
}

export function buildSafeTurnCompleteFrame(
  assign: TurnAssignFrame,
  res: TurnExecutionOutcome,
): { frame: TurnCompleteFrame; encoded: string } {
  const outcome = res.outcome === 'busy' ? 'cancelled' : res.outcome;
  const sanitized = sanitizeTurnCompletePayload({
    error: res.outcome === 'busy' ? TURN_BUSY_REASON : res.error,
    telemetry: res.telemetry,
  });
  const safeError = sanitized.error;
  const safeTelemetry = sanitized.telemetry;
  const safeSessionId =
    typeof res.sessionId === 'string' && res.sessionId.trim().length > 0 && res.sessionId.trim().length <= 256 && !/[\x00-\x1f\x7f]/.test(res.sessionId.trim())
      ? res.sessionId.trim()
      : undefined;
  let frame: TurnCompleteFrame = {
    type: 'turn.complete',
    turnId: assign.turnId,
    leaseEpoch: assign.leaseEpoch,
    outcome,
    ts: Date.now(),
    ...(res.outputSha256 !== undefined ? { outputSha256: res.outputSha256 } : {}),
    ...(safeSessionId !== undefined ? { sessionId: safeSessionId } : {}),
    ...(safeError !== undefined && safeError.trim().length > 0 ? { error: safeError } : {}),
    ...(safeTelemetry !== undefined ? { telemetry: safeTelemetry } : {}),
    ...(assign.traceparent !== undefined ? { traceparent: assign.traceparent } : {}),
  };
  try {
    return { frame, encoded: encodeFrame(frame) };
  } catch {
    frame = {
      type: 'turn.complete',
      turnId: assign.turnId,
      leaseEpoch: assign.leaseEpoch,
      outcome,
      ts: Date.now(),
      ...(res.outcome === 'error' ? { error: '[REDACTED_UNSAFE_ERROR]' } : {}),
      ...(res.outcome === 'busy' ? { error: TURN_BUSY_REASON } : {}),
    };
    return { frame, encoded: encodeFrame(frame) };
  }
}

export function computeReconnectDelayMs(
  attempt: number,
  reconnectBaseMs = 200,
  reconnectMaxMs = 15_000,
): number {
  const maxDelay = Math.max(1, reconnectMaxMs);
  const baseDelay = Math.min(maxDelay, Math.max(1, reconnectBaseMs) * Math.pow(2, Math.min(attempt, 8)));
  return Math.max(1, Math.min(maxDelay, Math.round(baseDelay * (0.75 + Math.random() * 0.5))));
}

interface HeartbeatControllerHost {
  now: () => number;
  isClosed: () => boolean;
  isConnected: () => boolean;
  sendRaw: (encoded: string) => void;
  buildPeriodicHeartbeatEncoded: () => string | { encoded: string; manifestRev?: number };
  onManifestSent: (manifestRev: number) => void;
  onForceReconnect: (reason: string) => void;
  watchdogIntervalMs?: number;
}

export class NodeHeartbeatController {
  private readonly host: HeartbeatControllerHost;
  private heartbeatIntervalMs: number;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private flushDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private flushPendingOpts: FlushHeartbeatOptions | null = null;
  private flushWaiters: Array<(acked: boolean) => void> = [];
  private watchdogTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatAckWaiters: HeartbeatWaiter[] = [];
  private heartbeatsSent = 0;
  private heartbeatsAcked = 0;
  private lastAckAt = 0;
  private lastTickAt = 0;

  constructor(host: HeartbeatControllerHost, heartbeatIntervalMs: number) {
    this.host = host;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
  }

  onConnected(heartbeatIntervalMs: number): void {
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    const ackNow = this.host.now();
    this.lastAckAt = ackNow;
    this.lastTickAt = ackNow;
    this.startHeartbeat();
    this.startWatchdog();
  }

  onMessageReceived(): void {
    this.lastAckAt = this.host.now();
  }

  onHeartbeatAck(acked: boolean): void {
    this.heartbeatsAcked += 1;
    while (this.heartbeatAckWaiters.length > 0 && this.heartbeatAckWaiters[0]!.targetSeq <= this.heartbeatsAcked) {
      const waiter = this.heartbeatAckWaiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.resolve(acked);
    }
  }

  resetTransport(): void {
    this.heartbeatsSent = 0;
    this.heartbeatsAcked = 0;
    this.stopHeartbeat();
    this.stopWatchdog();
    this.flushHeartbeatWaiters(false);
  }

  dispatchHeartbeatAndWait(encoded: string, timeoutMs: number, sentManifestRev?: number): Promise<boolean> {
    if (!this.host.isConnected()) return Promise.resolve(false);
    const targetSeq = ++this.heartbeatsSent;
    const promise = new Promise<boolean>((resolve) => {
      const waiter: HeartbeatWaiter = {
        targetSeq,
        resolve: (acked) => {
          if (acked && sentManifestRev !== undefined) this.host.onManifestSent(sentManifestRev);
          resolve(acked);
        },
        timer: setTimeout(() => {
          this.heartbeatAckWaiters = this.heartbeatAckWaiters.filter((w) => w !== waiter);
          resolve(false);
        }, Math.max(50, timeoutMs)),
      };
      waiter.timer.unref?.();
      this.heartbeatAckWaiters.push(waiter);
    });
    try {
      this.host.sendRaw(encoded);
    } catch {
      this.heartbeatsSent -= 1;
      const idx = this.heartbeatAckWaiters.findIndex((w) => w.targetSeq === targetSeq);
      if (idx !== -1) {
        const [w] = this.heartbeatAckWaiters.splice(idx, 1);
        clearTimeout(w!.timer);
        w!.resolve(false);
      }
      return promise;
    }
    this.startHeartbeat();
    return promise;
  }

  scheduleFlush(
    opts: FlushHeartbeatOptions,
    dispatchNow: (runOpts: FlushHeartbeatOptions) => Promise<boolean>,
  ): Promise<boolean> {
    if (this.host.isClosed()) return Promise.resolve(false);
    const debounceMs = opts.immediate ? 0 : Math.max(0, opts.debounceMs ?? 250);
    const merged: FlushHeartbeatOptions = {
      includeManifest: Boolean(this.flushPendingOpts?.includeManifest || opts.includeManifest),
      status: opts.status ?? this.flushPendingOpts?.status,
      drainReason: opts.drainReason ?? this.flushPendingOpts?.drainReason,
      timeoutMs: opts.timeoutMs ?? this.flushPendingOpts?.timeoutMs,
    };
    if (debounceMs === 0) {
      if (this.flushDebounceTimer !== null) { clearTimeout(this.flushDebounceTimer); this.flushDebounceTimer = null; }
      this.flushPendingOpts = null;
      const pending = this.flushWaiters;
      this.flushWaiters = [];
      return dispatchNow(merged).then(
        (acked) => { for (const w of pending) w(acked); return acked; },
        (err) => { for (const w of pending) w(false); throw err; },
      );
    }
    this.flushPendingOpts = merged;
    if (this.flushDebounceTimer !== null) clearTimeout(this.flushDebounceTimer);
    return new Promise<boolean>((resolve) => {
      this.flushWaiters.push(resolve);
      this.flushDebounceTimer = setTimeout(() => {
        this.flushDebounceTimer = null;
        const runOpts = this.flushPendingOpts ?? {};
        this.flushPendingOpts = null;
        const waiters = this.flushWaiters;
        this.flushWaiters = [];
        dispatchNow(runOpts).then(
          (acked) => { for (const w of waiters) w(acked); },
          () => { for (const w of waiters) w(false); },
        );
      }, debounceMs);
      this.flushDebounceTimer.unref?.();
    });
  }

  private flushHeartbeatWaiters(acked: boolean): void {
    const waiters = this.heartbeatAckWaiters;
    this.heartbeatAckWaiters = [];
    for (const w of waiters) { clearTimeout(w.timer); w.resolve(acked); }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.host.isConnected()) return;
      try {
        const built = this.host.buildPeriodicHeartbeatEncoded();
        const encoded = typeof built === 'string' ? built : built.encoded;
        const periodicManifestRev = typeof built === 'string' ? undefined : built.manifestRev;
        this.host.sendRaw(encoded);
        const seq = ++this.heartbeatsSent;
        if (periodicManifestRev !== undefined) {
          const waiter: HeartbeatWaiter = {
            targetSeq: seq,
            resolve: (acked) => {
              if (acked) this.host.onManifestSent(periodicManifestRev);
            },
            timer: setTimeout(() => {
              this.heartbeatAckWaiters = this.heartbeatAckWaiters.filter((w) => w !== waiter);
            }, Math.max(50, this.heartbeatIntervalMs * 2)),
          };
          waiter.timer.unref?.();
          this.heartbeatAckWaiters.push(waiter);
        }
      } catch {
        this.host.onForceReconnect('heartbeat_send_error');
      }
    }, Math.max(25, this.heartbeatIntervalMs));
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  private startWatchdog(): void {
    this.stopWatchdog();
    const effectiveIntervalMs = Math.max(25, this.heartbeatIntervalMs);
    const intervalMs = Math.max(10, this.host.watchdogIntervalMs ?? Math.min(effectiveIntervalMs, 5_000));
    this.lastTickAt = this.host.now();
    this.watchdogTimer = setInterval(() => {
      if (!this.host.isConnected()) return;
      const current = this.host.now();
      const tickDelta = current - this.lastTickAt;
      const ackDelta = current - this.lastAckAt;
      this.lastTickAt = current;
      if (tickDelta > effectiveIntervalMs + 5_000) this.host.onForceReconnect('clock_jump_sleep');
      else if (ackDelta > 2 * effectiveIntervalMs) this.host.onForceReconnect('heartbeat_timeout');
    }, intervalMs);
    this.watchdogTimer.unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdogTimer !== null) { clearInterval(this.watchdogTimer); this.watchdogTimer = null; }
  }

  close(): void {
    this.resetTransport();
    if (this.flushDebounceTimer !== null) { clearTimeout(this.flushDebounceTimer); this.flushDebounceTimer = null; }
    this.flushPendingOpts = null;
    const fWaiters = this.flushWaiters;
    this.flushWaiters = [];
    for (const w of fWaiters) w(false);
  }
}

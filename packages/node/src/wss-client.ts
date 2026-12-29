// Execution Node outbound-only WSS reverse-connect client (Route A Milestone A1).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  sanitizeOutboundText,
  sanitizeTurnProgressPayload,
} from './guardrails/outbound-redaction-guard.ts';
import { validateActionScopeText } from './action-scope.ts';
import { BlobIntegrityError } from './blob-store.ts';
import {
  deriveCasBaseUrlFromWsUrl,
  formatRemoteCasUploadError,
  isLocalDiskFullError,
  notifyCasHttpTransportReconnected,
} from './cas-http-client.ts';
import { canonicalizeLeafSigRoutePath, signLeafSigRequest } from './leaf-sig.ts';
import {
  ProtocolValidationError,
  TURN_BUSY_FEATURE,
  TURN_BUSY_REASON,
  decodeFrame,
  encodeFrame,
  type ActiveLeaseToken,
  type ControlHelloAckFrame,
  type NodeProtocolFrame,
  type NodeStatus,
  type RuntimeCapability,
  type TurnAssignFrame,
  type TurnCompleteFrame,
  type TurnProgressFrame,
  type TurnTelemetry,
} from './protocol.ts';
import {
  DEFAULT_WS_HANDSHAKE_TIMEOUT_MS,
  WebSocketHandshakeError,
  isRecoverableAuthFailureReason,
  openNode24WebSocket, startWebSocketPings,
  type NodeWebSocketConnection,
  type TransportConnection,
} from './rfc6455.ts';
import { DEFAULT_CLI_AUTH_CACHE_TTL_MS } from './scan/cli-probe-cache.ts';
import { remoteRuntimeId } from './setup/drivers.ts';
import {
  NodeHeartbeatController,
  applyDegradedRuntimeHealth,
  buildEffectiveManifest,
  buildHeartbeatFrame,
  buildHelloFrame,
  buildSafeTurnCompleteFrame,
  cloneRuntimeCapability,
  computeReconnectDelayMs,
  isTerminalCompletionReason,
  type ActiveLocalTurn,
  type ConnectWaiter,
  type FlushHeartbeatOptions,
  type LeafNodeClientOptions as BaseLeafNodeClientOptions,
  type TurnExecutionOutcome as BaseTurnExecutionOutcome,
} from './wss-client-protocol.ts';

export interface LeafNodeClientOptions extends BaseLeafNodeClientOptions {
  /**
   * Optional override (ms) for aborting in-flight worktree-leased turns if the WSS transport
   * stays disconnected past the host disconnect grace window. Defaults to `control.hello_ack.graceDisconnectMs`.
   */
  worktreeDisconnectGraceMs?: number;
  /**
   * Optional CAS HTTP adapter to notify immediately when the WSS transport reconnects,
   * aborting pre-reconnect stalled sockets in addition to the automatic `(baseUrl, nodeId)` link.
   */
  casHttpClient?: { notifyTransportReconnected(reason?: string): unknown };
}

export interface TurnExecutionOutcome extends BaseTurnExecutionOutcome {
  /** Local runtime driver ID that executed the turn (never sent on the wire). */
  runtimeId?: string;
}

export type {
  FlushHeartbeatOptions,
};

// Legacy gateways clear NACK cooldowns on heartbeat. Bound retries to at most
// one per default dispatch tick even when turn completion triggers a heartbeat.
const LEGACY_BUSY_RETRY_FLOOR_MS = 250;
const INITIAL_UPLOAD_BACKOFF_MS = 500;
const MAX_UPLOAD_BACKOFF_MS = 30_000;
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_COMPLETION_UPLOAD_CONCURRENCY = 6;
const STABLE_CONNECTION_MS = 10_000;
const BACKOFF_WAKE_PROBE_MS = 5_000;
const BACKOFF_WAKE_DRIFT_MS = 15_000;
// Start at 3.2s with the default 200ms base, including against older gateways.
const SUPERSEDED_BACKOFF_STEPS = 4;
const UNSUPPORTED_VERSION_BACKOFF_STEPS = 5;

export interface CompletionUploadOptions {
  /** Batch probe returning the subset of digests still missing on the Gateway. */
  probeMissing?: (digests: readonly string[]) => Promise<readonly string[]>;
  /** Bounded upload concurrency for artifact digests (default 6). */
  concurrency?: number;
}

const TERMINAL_CREDENTIAL_REVOKED_REASONS: ReadonlySet<string> = new Set([
  'credential_revoked',
  'revoked',
  'node_revoked',
  'invalid_node_token',
  'credential_not_found',
  'unknown_node',
  'forbidden',
  'permission_denied',
  'capability_denied',
  'placement_denied',
]);

const DEDICATED_WS_REVOKED_CLOSE_CODES: ReadonlySet<number> = new Set([4001, 4003]);

interface ActiveTurnRecord extends ActiveLocalTurn {
  worktreeLeaseId?: string;
  grace?: { timer: ReturnType<typeof setTimeout>; expiresAt: number };
}

export class LeafNodeClient {
  readonly nodeId: string;
  private readonly opts: LeafNodeClientOptions;
  private readonly now: () => number;
  private readonly runtimes: RuntimeCapability[];
  private readonly heartbeat: NodeHeartbeatController;
  private capabilities: string[] | undefined;
  private manifestRev: number | undefined; private lastSentManifestRev: number | undefined;
  private capabilityManifest: Record<string, unknown> | undefined;
  private nodeStatus: NodeStatus | undefined;
  private draining = false;
  private drainReason: string | undefined;
  private degraded = false;
  private degradedReason: string | undefined;
  private readonly degradedCapabilities = new Set<string>();
  private readonly authQuarantinedRuntimes = new Map<string, number>();
  private hadDegradedManifestOverlay = false;
  private conn: NodeWebSocketConnection | null = null; private handshakeComplete = false;
  private lastHelloAck: ControlHelloAckFrame | null = null; private connecting = false;
  private connectEpoch = 0;
  private connectAbort: AbortController | null = null;
  private stopWsPing?: () => void;
  private closed = false; private reconnectDisabled = false; private reconnectAttempt = 0;
  private connectedAt = 0;
  private hasConnectedOnce = false;
  private disconnectedSinceLastHelloAck = false;
  private superseded = false;
  private unsupportedVersion = false;
  private connectStarted = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffWakeProbe: ReturnType<typeof setInterval> | null = null;
  private helloAckTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly activeTurns = new Map<string, ActiveTurnRecord>();
  private readonly pendingDispatchCountByAgent = new Map<string, number>();
  private readonly legacyBusyActors = new Set<string>();
  private readonly pendingCompletions = new Map<string, TurnCompleteFrame>();
  private readonly notifyListeners = new Set<(frame: NodeProtocolFrame) => void>();
  private connectWaiters: ConnectWaiter[] = [];

  constructor(opts: LeafNodeClientOptions) {
    if (!opts.nodeId?.trim()) throw new Error('LeafNodeClient requires a non-empty nodeId');
    if (!opts.url?.trim()) throw new Error('LeafNodeClient requires a non-empty url');
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.nodeId = opts.nodeId;
    this.runtimes = (opts.runtimes ?? []).map((r) => cloneRuntimeCapability(r));
    this.capabilities = opts.capabilities !== undefined ? [...opts.capabilities] : undefined;
    this.manifestRev = opts.manifestRev;
    this.capabilityManifest = opts.capabilityManifest !== undefined ? structuredClone(opts.capabilityManifest) : undefined;
    this.nodeStatus = opts.status;
    this.draining = opts.status === 'draining';
    this.heartbeat = new NodeHeartbeatController(
      {
        now: this.now,
        isClosed: () => this.closed,
        isConnected: () => this.isConnected(),
        sendRaw: (encoded) => { this.conn!.send(encoded); },
        buildPeriodicHeartbeatEncoded: () => {
          this.opts.onPeriodicHeartbeat?.();
          this.pruneExpiredAuthQuarantines();
          const effectiveStatus = this.draining ? 'draining' : this.nodeStatus;
          const hasPendingManifest = this.manifestRev !== undefined && this.manifestRev !== this.lastSentManifestRev;
          const effectiveManifest = hasPendingManifest ? this.buildEffectiveManifestForHeartbeat() : undefined;
          const effectiveCaps = hasPendingManifest ? this.buildEffectiveCapabilities(this.capabilities) : undefined;
          const encoded = encodeFrame(buildHeartbeatFrame({
            nodeId: this.nodeId, runtimes: this.getRuntimes(), activeLeases: this.getActiveLeaseTokens(),
            features: this.buildEffectiveFeatures(this.opts.getFeatures?.()),
            status: effectiveStatus, drainReason: effectiveStatus === 'draining' ? this.drainReason : undefined,
            ...(hasPendingManifest && effectiveCaps !== undefined ? { capabilities: effectiveCaps } : {}),
            ...(hasPendingManifest ? { manifestRev: this.manifestRev } : {}),
            ...(hasPendingManifest && effectiveManifest !== undefined ? { capabilityManifest: effectiveManifest } : {}),
          }));
          return hasPendingManifest ? { encoded, manifestRev: this.manifestRev } : encoded;
        },
        onManifestSent: (rev) => {
          this.lastSentManifestRev = rev;
          if (!this.degraded && this.manifestRev === rev) {
            this.hadDegradedManifestOverlay = false;
          }
        },
        onForceReconnect: (reason) => this.forceReconnect(reason),
        watchdogIntervalMs: opts.watchdogIntervalMs,
      },
      opts.heartbeatIntervalMs ?? 15_000,
    );
  }

  isConnected(): boolean { return this.handshakeComplete && this.conn !== null && this.conn.isOpen(); }
  isDraining(): boolean { return this.draining; }
  markDegraded(reason: string, capabilities?: readonly string[], opts: { immediate?: boolean; timeoutMs?: number } = {}): Promise<boolean> {
    this.degraded = true;
    if (this.capabilityManifest === undefined) this.hadDegradedManifestOverlay = true;
    const safeReason = sanitizeOutboundText(reason, 256).trim();
    if (safeReason) this.degradedReason = safeReason;
    for (const cap of capabilities ?? []) if (cap.trim()) this.degradedCapabilities.add(cap.trim());
    this.manifestRev = (this.manifestRev ?? 0) + 1;
    return this.flushHeartbeat({ includeManifest: true, immediate: opts.immediate ?? true, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
  }
  clearDegraded(capabilities?: readonly string[]): void {
    const prevDegraded = this.degraded;
    const prevCount = this.degradedCapabilities.size;
    const prevQuarantineCount = this.authQuarantinedRuntimes.size;
    if (!capabilities || capabilities.length === 0) {
      this.degraded = false;
      this.degradedReason = undefined;
      this.degradedCapabilities.clear();
      this.authQuarantinedRuntimes.clear();
    } else {
      for (const cap of capabilities) {
        const trimmed = cap.trim();
        this.degradedCapabilities.delete(trimmed);
        const stripped = trimmed.replace(/^cli(?:-auth)?:/i, '').trim();
        if (stripped) this.authQuarantinedRuntimes.delete(remoteRuntimeId(stripped));
      }
      if (this.degradedCapabilities.size === 0) {
        this.degraded = false;
        this.degradedReason = undefined;
      }
    }
    if (
      prevDegraded !== this.degraded ||
      prevCount !== this.degradedCapabilities.size ||
      prevQuarantineCount !== this.authQuarantinedRuntimes.size
    ) {
      this.manifestRev = (this.manifestRev ?? 0) + 1;
    }
  }
  private pruneExpiredAuthQuarantines(): void {
    if (this.authQuarantinedRuntimes.size === 0) return;
    const nowMs = this.now();
    const expiredCaps: string[] = [];
    for (const [rtId, expiresAt] of this.authQuarantinedRuntimes) {
      if (expiresAt <= nowMs) {
        this.authQuarantinedRuntimes.delete(rtId);
        expiredCaps.push(`cli:${rtId}`, `cli-auth:${rtId}`);
      }
    }
    if (expiredCaps.length > 0) {
      this.clearDegraded(expiredCaps);
    }
  }
  private isRuntimeAuthQuarantined(agentType: string): boolean {
    const trimmed = agentType.trim();
    if (!trimmed || trimmed === 'default') return false;
    const exp = this.authQuarantinedRuntimes.get(remoteRuntimeId(trimmed));
    return exp !== undefined && exp > this.now();
  }
  private buildEffectiveCapabilities(baseCaps: readonly string[] | undefined): string[] | undefined {
    this.pruneExpiredAuthQuarantines();
    if (baseCaps === undefined) return undefined;
    if (this.authQuarantinedRuntimes.size === 0) return [...baseCaps];
    return baseCaps.filter((cap) => {
      const m = /^cli(?:-auth)?:(.+)$/i.exec(cap.trim());
      return !m || !this.isRuntimeAuthQuarantined(m[1]!);
    });
  }
  private buildEffectiveFeatures(baseFeatures: readonly string[] | undefined): string[] | undefined {
    this.pruneExpiredAuthQuarantines();
    if (baseFeatures === undefined) return undefined;
    if (this.authQuarantinedRuntimes.size === 0) return [...baseFeatures];
    return baseFeatures.filter((feat) => {
      const parts = feat.split(':');
      return parts[0] !== 'sandbox' || !parts[1] || !this.isRuntimeAuthQuarantined(parts[1]);
    });
  }
  setDraining(draining: boolean, drainReason?: string): void {
    this.draining = draining;
    if (draining) { this.nodeStatus = 'draining'; this.drainReason = drainReason?.trim() ? drainReason.trim() : undefined; }
    else { this.drainReason = undefined; if (this.nodeStatus === 'draining') this.nodeStatus = 'online'; }
  }
  getRuntimes(): RuntimeCapability[] {
    this.pruneExpiredAuthQuarantines();
    const applyAuthQuarantine = (rt: RuntimeCapability): RuntimeCapability =>
      this.isRuntimeAuthQuarantined(rt.agentType)
        ? { ...rt, health: 'degraded', availableConcurrency: 0 }
        : rt;
    if (this.opts.getRuntimes) {
      return this.opts.getRuntimes().map((r) => {
        const pending = this.pendingDispatchCountByAgent.get(r.agentType) ?? 0;
        const availableConcurrency = Math.max(0, Math.min(r.maxConcurrency, r.availableConcurrency - pending));
        return applyAuthQuarantine(
          applyDegradedRuntimeHealth(cloneRuntimeCapability(r, availableConcurrency), this.degraded, this.degradedCapabilities),
        );
      });
    }
    return this.runtimes.map((r) =>
      applyAuthQuarantine(applyDegradedRuntimeHealth(cloneRuntimeCapability(r), this.degraded, this.degradedCapabilities)),
    );
  }
  updateCapabilities(update: { capabilities?: readonly string[]; manifestRev?: number; capabilityManifest?: Record<string, unknown> }): void {
    const nextCapabilities = update.capabilities !== undefined ? [...update.capabilities] : undefined;
    const nextManifest = update.capabilityManifest !== undefined ? structuredClone(update.capabilityManifest) : undefined;
    encodeFrame(buildHeartbeatFrame({
      nodeId: this.nodeId, runtimes: [], activeLeases: [],
      capabilities: nextCapabilities, manifestRev: update.manifestRev, capabilityManifest: nextManifest,
    }));
    if (nextCapabilities !== undefined) this.capabilities = nextCapabilities;
    if (update.manifestRev !== undefined) this.manifestRev = update.manifestRev;
    if (nextManifest !== undefined) this.capabilityManifest = nextManifest;
    // Runtime availability can change without a config revision, even while
    // waiting for hello_ack. Keep the new view pending until sent.
    if (nextCapabilities !== undefined || nextManifest !== undefined) this.lastSentManifestRev = undefined;
  }
  getPendingDispatchCount(agentType?: string): number {
    if (agentType !== undefined) return this.pendingDispatchCountByAgent.get(agentType) ?? 0;
    let total = 0;
    for (const c of this.pendingDispatchCountByAgent.values()) total += c;
    return total;
  }
  /** Turns whose local executor is still running. Completion delivery is tracked separately. */
  getActiveTurnCount(): number { return this.activeTurns.size; }
  /** Completed turns still flushing CAS and waiting for the gateway acknowledgement. */
  getPendingCompletionCount(): number {
    return this.pendingCompletions.size;
  }
  abortActiveTurns(reason = 'node_shutdown'): string[] {
    const aborted: string[] = [];
    for (const active of this.activeTurns.values()) {
      aborted.push(active.turnId);
      if (!active.abortController.signal.aborted) active.abortController.abort(reason);
    }
    return aborted;
  }
  sendTurnProgress(
    turnId: string,
    leaseEpoch: number,
    status: 'running' | 'streaming',
    summary?: string,
    traceparent?: string,
    events?: TurnProgressFrame['events'],
    telemetry?: TurnTelemetry,
  ): boolean {
    if (!this.isConnected() || !this.conn) return false;
    const safeSummary = summary !== undefined
      ? sanitizeTurnProgressPayload({ summary }).summary
      : undefined;
    try {
      this.conn.send(encodeFrame({
        type: 'turn.progress', turnId, leaseEpoch, status,
        ...(safeSummary !== undefined ? { summary: safeSummary } : {}),
        ...(traceparent !== undefined ? { traceparent } : {}),
        ...(events !== undefined && events.length > 0 ? { events } : {}),
        ...(telemetry !== undefined ? { telemetry } : {}),
        ts: Date.now(),
      }));
      return true;
    } catch { return false; }
  }
  onNotify(handler: (frame: NodeProtocolFrame) => void): () => void {
    this.notifyListeners.add(handler); return () => { this.notifyListeners.delete(handler); };
  }

  getActiveLeaseTokens(): ActiveLeaseToken[] {
    const tokens: ActiveLeaseToken[] = [];
    for (const a of this.activeTurns.values()) {
      if (a.staleCancelled && a.abortController.signal.aborted) continue;
      tokens.push({ turnId: a.turnId, leaseEpoch: a.leaseEpoch, state: 'running' });
    }
    for (const p of this.pendingCompletions.values()) {
      if (!this.activeTurns.has(p.turnId)) tokens.push({ turnId: p.turnId, leaseEpoch: p.leaseEpoch, state: 'completing' });
    }
    return tokens;
  }

  async ensureConnected(timeoutMs = 15_000): Promise<ControlHelloAckFrame> {
    return this.isConnected() && this.lastHelloAck ? this.lastHelloAck : this.connect(timeoutMs);
  }

  connect(timeoutMs = 15_000): Promise<ControlHelloAckFrame> {
    this.closed = false;
    this.reconnectDisabled = false;
    this.connectStarted = true;
    this.clearReconnectTimer();
    if (this.isConnected() && this.lastHelloAck) {
      return Promise.resolve(this.lastHelloAck);
    }
    const promise = new Promise<ControlHelloAckFrame>((resolve, reject) => {
      const waiter: ConnectWaiter = {
        resolve, reject,
        timer: Number.isFinite(timeoutMs)
          ? setTimeout(() => {
              this.connectWaiters = this.connectWaiters.filter((w) => w !== waiter);
              reject(new Error(`Timed out waiting for control.hello_ack after ${timeoutMs}ms`));
            }, timeoutMs)
          : (undefined as unknown as ReturnType<typeof setTimeout>),
      };
      waiter.timer?.unref?.();
      this.connectWaiters.push(waiter);
    });
    void this.establishConnection();
    return promise;
  }

  private clearHelloAckTimer(): void {
    if (this.helloAckTimer !== null) { clearTimeout(this.helloAckTimer); this.helloAckTimer = null; }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.backoffWakeProbe !== null) { clearInterval(this.backoffWakeProbe); this.backoffWakeProbe = null; }
  }

  private abortHandshake(reason: string): void {
    this.connectEpoch += 1;
    this.connecting = false;
    this.connectAbort?.abort(new Error(reason));
    this.connectAbort = null;
  }

  /** Prevents future automatic reconnects and cancels any pending reconnect timer without tearing down active turns. */
  disableReconnect(): void {
    this.reconnectDisabled = true;
    this.clearReconnectTimer();
    if (!this.conn) {
      this.abortHandshake('reconnect disabled');
      for (const w of this.connectWaiters.splice(0)) {
        if (w.timer) clearTimeout(w.timer);
        w.reject(new Error('LeafNodeClient reconnect disabled'));
      }
    }
  }

  /**
   * Notifies the client that the host OS resumed from sleep/hibernation:
   * resets exponential reconnect backoff and immediately re-establishes the WSS transport
   * after fencing worktrees whose grace timer may have frozen during sleep.
   */
  notifySystemWake(reason = 'system_wake'): void {
    if (this.closed) return;
    const now = this.now();
    for (const active of this.activeTurns.values()) {
      if (active.grace && now >= active.grace.expiresAt) this.expireWorktreeTurn(active);
    }
    if (this.reconnectDisabled) return;
    this.reconnectAttempt = 0;
    if (this.conn) {
      this.forceReconnect(reason, true);
      return;
    }
    this.clearReconnectTimer();
    if (this.connecting) this.abortHandshake(reason);
    if (this.connectStarted) {
      void this.establishConnection();
    }
  }

  private buildConnectHeaders(): Record<string, string> {
    const connectHeaders: Record<string, string> = { ...(this.opts.headers ?? {}) };
    if (this.opts.privateKeyPem && !Object.keys(connectHeaders).some((k) => k.toLowerCase() === 'authorization')) {
      const canonical = canonicalizeLeafSigRoutePath(this.opts.url);
      connectHeaders.Authorization = signLeafSigRequest({
        method: 'GET', path: canonical.ok ? canonical.path : this.opts.url, nodeId: this.nodeId,
        privateKeyPem: this.opts.privateKeyPem, ts: this.now(),
      }).authorization;
    } else if (this.opts.authToken && !Object.keys(connectHeaders).some((k) => k.toLowerCase() === 'authorization')) {
      connectHeaders.Authorization = `Bearer ${this.opts.authToken}`;
    }
    return connectHeaders;
  }

  private async establishConnection(): Promise<void> {
    if (this.closed || this.reconnectDisabled || this.connecting || (this.conn !== null && this.conn.isOpen())) return;
    const epoch = ++this.connectEpoch;
    this.connecting = true;
    const connectAbort = new AbortController();
    this.connectAbort = connectAbort;
    const handshakeTimeoutMs = this.opts.handshakeTimeoutMs ?? DEFAULT_WS_HANDSHAKE_TIMEOUT_MS;
    let conn: NodeWebSocketConnection;
    let connectHeaders: Record<string, string>;
    try {
      if (this.opts.beforeConnect) {
        await this.opts.beforeConnect(this.reconnectAttempt);
        if (this.closed || epoch !== this.connectEpoch) return;
      }
      connectHeaders = this.buildConnectHeaders();
    } catch {
      if (epoch === this.connectEpoch) { this.connecting = false; this.connectAbort = null; }
      if (!this.closed && epoch === this.connectEpoch) {
        this.opts.onConnectError?.('auth_header_error');
        this.scheduleReconnect();
      }
      return;
    }
    try {
      conn = await openNode24WebSocket(this.opts.url, {
        authToken: this.opts.privateKeyPem ? undefined : this.opts.authToken,
        headers: connectHeaders, handshakeTimeoutMs, signal: connectAbort.signal,
      });
    } catch (err: unknown) {
      if (this.closed || epoch !== this.connectEpoch) return;
      this.connecting = false;
      const failure = err instanceof WebSocketHandshakeError ? err : undefined;
      const rejectedStatus = failure?.statusCode;
      if (rejectedStatus === 401 || rejectedStatus === 403) {
        const explicitReason = failure?.authReason ?? failure?.errorCode;
        const rejectedWwwAuthenticate = failure?.wwwAuthenticate;
        const rejectedContentType = failure?.contentType;
        const isTerminalExplicitReason =
          Boolean(explicitReason) &&
          !isRecoverableAuthFailureReason(explicitReason) &&
          TERMINAL_CREDENTIAL_REVOKED_REASONS.has(explicitReason!);

        if (explicitReason && !isTerminalExplicitReason) {
          this.opts.onDisconnected?.(`${explicitReason}:http_${rejectedStatus}`);
          if (!this.closed && !this.reconnectDisabled) this.scheduleReconnect();
          return;
        }
        if (!explicitReason) {
          // Never latch permanent credential revocation on bare or proxy/WAF/CDN HTTP 403
          // responses (e.g. Cloudflare/Nginx maintenance text/html or empty 403 without Leaf's
          // explicit revocation header/JSON code); retry with bounded exponential backoff instead.
          if (rejectedStatus === 403) {
            this.opts.onDisconnected?.('proxy_forbidden:http_403');
            if (!this.closed && !this.reconnectDisabled) this.scheduleReconnect();
            return;
          }
          const isProxyWwwAuth =
            Boolean(rejectedWwwAuthenticate) && !/^(?:leafsig|bearer)\b/i.test(rejectedWwwAuthenticate!);
          const isNonLeafProxyBody = Boolean(rejectedContentType);
          if (isProxyWwwAuth || isNonLeafProxyBody) {
            this.opts.onDisconnected?.('proxy_auth_required:http_401');
            if (!this.closed && !this.reconnectDisabled) this.scheduleReconnect();
            return;
          }
          // For backward compatibility with older Leaf servers that emit a bare empty-body HTTP 401
          // without X-Leaf-Auth-Reason, fall through to permanent revocation only when no proxy
          // challenge or non-JSON response body is present.
        }
        const reason = `credential_revoked:http_${rejectedStatus}`;
        const authErr = new Error(
          `WebSocket upgrade rejected: credential_revoked (HTTP ${rejectedStatus}). Run leaf node pair with a new pairing code.`,
        ) as Error & { statusCode?: number };
        authErr.statusCode = rejectedStatus;
        const waiters = this.connectWaiters;
        this.connectWaiters = [];
        for (const w of waiters) { if (w.timer) clearTimeout(w.timer); w.reject(authErr); }
        this.opts.onDisconnected?.(reason);
        return;
      }
      const code = (err as NodeJS.ErrnoException | null)?.code;
      this.opts.onConnectError?.(typeof code === 'string' && code ? code : 'connect_failed');
      this.scheduleReconnect();
      return;
    } finally {
      if (epoch === this.connectEpoch) { this.connecting = false; this.connectAbort = null; }
    }
    if (this.closed || epoch !== this.connectEpoch) {
      try { conn.close(1001, 'stale_connect'); } catch { /* ignore */ }
      return;
    }

    this.conn = conn; this.handshakeComplete = false;
    this.stopWsPing = startWebSocketPings(conn, this.opts.heartbeatIntervalMs ?? 15_000, () => {
      if (this.conn === conn) this.forceReconnect('ws_ping_timeout', true);
    });
    this.heartbeat.resetTransport();
    conn.onMessage((raw) => this.handleMessage(conn, raw));
    conn.onClose((code, reason) => {
      if (this.conn !== conn) return;
      if (reason === 'unsupported_protocol_version') {
        this.handleUnsupportedVersion(conn, reason);
        return;
      }
      const normCloseReason = reason.trim().toLowerCase();
      if (
        DEDICATED_WS_REVOKED_CLOSE_CODES.has(code) &&
        (!normCloseReason || TERMINAL_CREDENTIAL_REVOKED_REASONS.has(normCloseReason))
      ) {
        this.resetDisconnectedTransport();
        const authErr = new Error(
          `WebSocket closed: credential_revoked (close ${code}). Run leaf node pair with a new pairing code.`,
        ) as Error & { closeCode?: number };
        authErr.closeCode = code;
        const waiters = this.connectWaiters;
        this.connectWaiters = [];
        for (const w of waiters) { if (w.timer) clearTimeout(w.timer); w.reject(authErr); }
        this.opts.onDisconnected?.('credential_revoked');
        return;
      }
      this.resetDisconnectedTransport();
      if (reason === 'superseded_by_reconnect') this.superseded = true;
      const retryDelayMs = this.scheduleReconnect();
      this.opts.onDisconnected?.(reason || 'transport_closed', retryDelayMs);
    });
    const effectiveStatus = this.draining ? 'draining' : this.nodeStatus;
    const effectiveManifest = this.buildEffectiveManifestForHeartbeat();
    this.clearHelloAckTimer();
    this.helloAckTimer = setTimeout(() => {
      this.helloAckTimer = null;
      if (this.conn === conn && !this.handshakeComplete) this.forceReconnect('hello_ack_timeout');
    }, Math.max(1, Math.floor(handshakeTimeoutMs)));
    this.helloAckTimer.unref?.();
    try {
      conn.send(encodeFrame(buildHelloFrame({
        nodeId: this.nodeId, os: this.opts.os, arch: this.opts.arch, onlyIfVacant: this.superseded,
        runtimes: this.getRuntimes(), activeLeases: this.getActiveLeaseTokens(),
        effectiveStatus, placement: this.opts.placement, capabilities: this.buildEffectiveCapabilities(this.capabilities),
        transportMode: this.opts.transportMode, manifestRev: this.manifestRev,
        effectiveManifest, features: this.buildEffectiveFeatures(this.opts.getFeatures?.() ?? this.opts.features),
        appVersion: this.opts.appVersion, nodeSha: this.opts.nodeSha,
      })));
      this.lastSentManifestRev = this.manifestRev;
    } catch {
      this.forceReconnect('hello_send_error');
    }
  }

  private completionDir?: string;
  private uploadOutput?: (sha: string, opts?: { skipHead?: boolean }) => Promise<boolean>;
  private probeMissingOutputs?: (digests: readonly string[]) => Promise<readonly string[]>;
  private uploadConcurrency = DEFAULT_COMPLETION_UPLOAD_CONCURRENCY;
  private readonly uploads = new WeakMap<
    TurnCompleteFrame,
    { digests: string[]; next: number; artifactPaths?: Readonly<Record<string, string>> }
  >();
  private readonly uploading = new Set<TurnCompleteFrame>();
  private readonly checkpointGen = new Map<string, number>();
  private readonly checkpointQueues = new Map<string, Promise<void>>();
  private readonly lastCheckpointPayload = new Map<string, string>();
  private readonly pendingCheckpointFrames = new WeakSet<TurnCompleteFrame>();
  private uploadRetryAt = 0;
  private uploadRetryTimer?: ReturnType<typeof setTimeout>;
  private uploadBackoffMs = INITIAL_UPLOAD_BACKOFF_MS;

  private completionPath(turnId: string): string {
    return path.join(this.completionDir!, crypto.createHash('sha256').update(turnId).digest('hex') + '.json');
  }

  /** Restore before hello so the server reconciles ownership before any CAS writes. */
  enableCompletionRecovery(
    root: string,
    upload?: (sha: string, opts?: { skipHead?: boolean }) => Promise<boolean>,
    opts?: CompletionUploadOptions,
  ): void {
    if (this.conn || this.connecting || this.completionDir) throw new Error('completion_recovery_already_started');
    const scope = crypto.createHash('sha256').update(JSON.stringify([this.opts.url, this.nodeId])).digest('hex');
    // Keep the namespace prefix for every read, rename and removal below this directory.
    const dir = path.toNamespacedPath(path.join(root, 'pending-turns', scope));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.completionDir = dir;
    this.uploadOutput = upload;
    this.probeMissingOutputs = opts?.probeMissing;
    this.uploadConcurrency = opts?.concurrency !== undefined && Number.isFinite(opts.concurrency)
      ? Math.max(1, Math.trunc(opts.concurrency))
      : DEFAULT_COMPLETION_UPLOAD_CONCURRENCY;
    for (const name of fs.readdirSync(dir)) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const { encoded, uploads, nextUpload, retryAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
        const frame = decodeFrame(encoded);
        if (!Array.isArray(uploads) || !uploads.every((sha) => typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha))) throw new Error();
        if (frame.type !== 'turn.complete' || file !== this.completionPath(frame.turnId)) throw new Error();
        if (uploads.length) {
          // Old checkpoints and invalid cursors safely replay from the start.
          const next = Number.isInteger(nextUpload) && nextUpload >= 0 && nextUpload < uploads.length ? nextUpload : 0;
          this.uploads.set(frame, { digests: uploads, next });
          if (Number.isSafeInteger(retryAt) && retryAt - this.now() <= MAX_TIMER_MS) {
            this.uploadRetryAt = Math.max(this.uploadRetryAt, retryAt);
          }
        }
        this.pendingCompletions.set(frame.turnId, frame);
      } catch {
        // Omit the damaged token from hello so its lease can be reclaimed.
        process.emitWarning('Invalid pending completion ' + name);
      }
    }
  }

  private buildCheckpointPayload(frame: TurnCompleteFrame): string {
    const batch = this.uploads.get(frame);
    // Keep every digest pinned for local GC while the batch is pending.
    return JSON.stringify({
      encoded: encodeFrame(frame),
      uploads: batch?.digests ?? [],
      ...(batch && this.uploadRetryAt > this.now() ? { nextUpload: batch.next, retryAt: this.uploadRetryAt } : {}),
    });
  }

  private checkpointAsync(frame: TurnCompleteFrame, opts: { durable: boolean }): Promise<void> {
    if (!this.completionDir) return Promise.resolve();
    const data = this.buildCheckpointPayload(frame);
    if (!opts.durable && this.lastCheckpointPayload.get(frame.turnId) === data) {
      return this.checkpointQueues.get(frame.turnId) ?? Promise.resolve();
    }
    const gen = this.checkpointGen.get(frame.turnId) ?? 0;
    const dest = this.completionPath(frame.turnId);
    const prev = this.checkpointQueues.get(frame.turnId) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        if ((this.checkpointGen.get(frame.turnId) ?? 0) !== gen) return;
        const temp = path.join(path.dirname(dest), `.tmp-${crypto.randomBytes(8).toString('hex')}`);
        const fh = await fs.promises.open(temp, 'wx', 0o600);
        try {
          await fh.writeFile(data, 'utf8');
          if (opts.durable) {
            await fh.datasync();
          }
          await fh.close();
          if ((this.checkpointGen.get(frame.turnId) ?? 0) !== gen) {
            await fs.promises.unlink(temp).catch(() => undefined);
            return;
          }
          await fs.promises.rename(temp, dest);
          this.lastCheckpointPayload.set(frame.turnId, data);
        } catch (error) {
          await fh.close().catch(() => undefined);
          await fs.promises.unlink(temp).catch(() => undefined);
          throw error;
        }
      });
    const tracked = run
      .catch(() => undefined)
      .finally(() => {
        if (this.checkpointQueues.get(frame.turnId) === tracked) {
          this.checkpointQueues.delete(frame.turnId);
        }
      });
    this.checkpointQueues.set(frame.turnId, tracked);
    return run;
  }

  private forgetCompletion(turnId: string): void {
    this.pendingCompletions.delete(turnId);
    this.lastCheckpointPayload.delete(turnId);
    const nextGen = (this.checkpointGen.get(turnId) ?? 0) + 1;
    this.checkpointGen.set(turnId, nextGen);
    if (!this.completionDir) {
      this.checkpointGen.delete(turnId);
      return;
    }
    const dest = this.completionPath(turnId);
    const inflight = this.checkpointQueues.get(turnId);
    if (!inflight) {
      this.checkpointGen.delete(turnId);
      try { fs.rmSync(dest, { force: true }); }
      catch { process.emitWarning('Failed to remove acknowledged completion'); }
      return;
    }
    try { fs.rmSync(dest, { force: true }); } catch { /* may not exist yet */ }
    const cleanup = inflight
      .catch(() => undefined)
      .then(async () => {
        if ((this.checkpointGen.get(turnId) ?? 0) !== nextGen) return;
        try { await fs.promises.rm(dest, { force: true }); }
        catch { process.emitWarning('Failed to remove acknowledged completion'); }
      })
      .finally(() => {
        if (this.checkpointQueues.get(turnId) === cleanup) {
          this.checkpointQueues.delete(turnId);
        }
        if ((this.checkpointGen.get(turnId) ?? 0) === nextGen && !this.pendingCompletions.has(turnId)) {
          this.checkpointGen.delete(turnId);
        }
      });
    this.checkpointQueues.set(turnId, cleanup);
  }

  // The Gateway charges PUTs per node, including the final result. Pause all
  // batches together without blocking heartbeat, reconciliation or cancellation.
  private deferUploads(retryAfterMs?: number): boolean {
    const now = this.now();
    if (retryAfterMs !== undefined) {
      // Concurrent responses can extend the deadline, but only advance the
      // fallback backoff once per window, regardless of the number of turns.
      if (this.uploadRetryAt <= now) {
        this.uploadRetryAt = now + this.uploadBackoffMs;
        this.uploadBackoffMs = Math.min(MAX_UPLOAD_BACKOFF_MS, this.uploadBackoffMs * 2);
      }
      if (Number.isSafeInteger(retryAfterMs) && retryAfterMs <= MAX_TIMER_MS) {
        this.uploadRetryAt = Math.max(this.uploadRetryAt, now + retryAfterMs);
      }
    }
    const delay = this.uploadRetryAt - now;
    if (delay <= 0) return false;
    if (!this.uploadRetryTimer) {
      this.uploadRetryTimer = setTimeout(() => {
        this.uploadRetryTimer = undefined;
        for (const frame of this.pendingCompletions.values()) {
          if (this.uploads.has(frame)) void this.deliverCompletion(frame);
        }
      }, Math.min(delay, MAX_TIMER_MS)).unref();
    }
    return true;
  }

  private async emitCompletionUploadFailure(frame: TurnCompleteFrame, sha: string, cause?: unknown): Promise<void> {
    const kind = sha === frame.outputSha256 ? 'output' : 'artifact';
    const artifactPath = kind === 'artifact' ? this.uploads.get(frame)?.artifactPaths?.[sha] : undefined;
    const failure: TurnCompleteFrame = {
      type: 'turn.complete', turnId: frame.turnId, leaseEpoch: frame.leaseEpoch,
      outcome: 'error', error: formatRemoteCasUploadError(kind, sha, cause, artifactPath), ts: Date.now(),
    };
    this.pendingCompletions.set(frame.turnId, failure);
    this.pendingCheckpointFrames.add(failure);
    try {
      await this.checkpointAsync(failure, { durable: true });
    } catch {
      process.emitWarning('Completion checkpoint failed');
    } finally {
      this.pendingCheckpointFrames.delete(failure);
    }
    if (this.pendingCompletions.get(frame.turnId) !== failure) return;
    void this.deliverCompletion(failure);
  }

  private async uploadSingleDigest(
    frame: TurnCompleteFrame,
    sha: string,
    skipHead: boolean,
    current: () => boolean,
  ): Promise<{ outcome: 'ok' | 'deferred' | 'aborted' } | { outcome: 'failed'; error?: unknown }> {
    let lastError: unknown;
    for (let attempt = 0; ; attempt++) {
      if (!current() || !this.isConnected()) return { outcome: 'aborted' };
      if (this.deferUploads()) return { outcome: 'deferred' };
      let permanent = !this.uploadOutput;
      if (!this.uploadOutput) {
        lastError = new Error('remote_sync_unavailable');
      }
      try {
        if (await this.uploadOutput?.(sha, skipHead ? { skipHead: true } : undefined)) {
          this.uploadBackoffMs = INITIAL_UPLOAD_BACKOFF_MS;
          return { outcome: 'ok' };
        }
        if (this.uploadOutput) {
          lastError = new Error('remote_sync_unavailable');
          permanent = true;
        }
      } catch (err) {
        lastError = err;
        if (!current()) return { outcome: 'aborted' };
        const { status, retryAfterMs, code } = (err ?? {}) as {
          status?: number;
          retryAfterMs?: number;
          code?: string;
        };
        if (status === 429 || (status === 503 && retryAfterMs !== undefined)) {
          // Flow control doesn't consume the upload failure budget. Keep
          // the original outcome and resume at this digest even on restart.
          this.deferUploads(retryAfterMs ?? 0);
          return { outcome: 'deferred' };
        }
        permanent =
          err instanceof BlobIntegrityError ||
          code === 'ERR_BUFFER_TOO_LARGE' ||
          isLocalDiskFullError(err) ||
          (status !== undefined && ((status >= 400 && status < 500 && status !== 408) || status === 501 || status === 507));
      }
      if (!current() || !this.isConnected()) return { outcome: 'aborted' };
      if (permanent || attempt === 5) return { outcome: 'failed', error: lastError };
      await new Promise<void>((resolve) => setTimeout(resolve, INITIAL_UPLOAD_BACKOFF_MS * 2 ** attempt).unref());
    }
  }

  private async deliverCompletion(frame: TurnCompleteFrame): Promise<void> {
    if (!this.isConnected() || this.uploading.has(frame) || this.pendingCheckpointFrames.has(frame)) return;
    const current = () => this.pendingCompletions.get(frame.turnId) === frame;
    const batch = this.uploads.get(frame);
    if (batch) {
      this.uploading.add(frame);
      let deferred = false;
      try {
        let probedByBatch = false;
        let skipHeadOnFallback = false;
        if (batch.next < batch.digests.length && this.probeMissingOutputs) {
          if (!current() || !this.isConnected()) return;
          if (this.deferUploads()) return;
          const pendingAll = batch.digests.slice(batch.next);
          try {
            const missingList = await this.probeMissingOutputs(pendingAll);
            if (!current() || !this.isConnected()) return;
            const missingSet = new Set(missingList);
            const hasTrailingOutput = Boolean(
              frame.outputSha256 && batch.digests[batch.digests.length - 1] === frame.outputSha256,
            );
            const artifactEnd = hasTrailingOutput ? batch.digests.length - 1 : batch.digests.length;
            const donePrefix = batch.digests.slice(0, batch.next);
            const alreadyPresent: string[] = [];
            const missingArtifacts: string[] = [];
            for (let i = batch.next; i < artifactEnd; i++) {
              const sha = batch.digests[i]!;
              if (missingSet.has(sha)) missingArtifacts.push(sha);
              else alreadyPresent.push(sha);
            }
            let outputStillMissing = false;
            if (hasTrailingOutput && batch.next <= artifactEnd) {
              const outSha = batch.digests[artifactEnd]!;
              if (missingSet.has(outSha)) outputStillMissing = true;
              else alreadyPresent.push(outSha);
            }
            batch.digests = [
              ...donePrefix,
              ...alreadyPresent,
              ...missingArtifacts,
              ...(outputStillMissing ? [frame.outputSha256!] : []),
            ];
            batch.next = donePrefix.length + alreadyPresent.length;
            probedByBatch = true;
          } catch (err) {
            if (!current() || !this.isConnected()) return;
            const { status, retryAfterMs } = (err ?? {}) as { status?: number; retryAfterMs?: number };
            if (status === 429 || (status === 503 && retryAfterMs !== undefined)) {
              deferred = this.deferUploads(retryAfterMs ?? 0);
              return;
            }
            // Do not fail the completed turn solely on a probe error (including proxy 401/403 on `/missing`
            // or `HEAD`): proceed to direct per-digest PUT so proxies restricting probe methods still succeed,
            // while genuinely unauthorized credentials fail fast (0 retries) on PUT with full error detail.
            if (status === 401 || status === 403 || status === 405 || status === 501) {
              skipHeadOnFallback = true;
            }
          }
        }

        const skipHead = probedByBatch || skipHeadOnFallback;
        // Phase A: upload pending artifact digests with bounded concurrency, preserving outputSha256 last.
        const hasTrailingOutput = Boolean(
          frame.outputSha256 &&
          batch.next < batch.digests.length &&
          batch.digests[batch.digests.length - 1] === frame.outputSha256,
        );
        const artifactEnd = hasTrailingOutput ? batch.digests.length - 1 : batch.digests.length;
        if (batch.next < artifactEnd) {
          const pendingArtifacts = batch.digests.slice(batch.next, artifactEnd);
          const completed = new Set<string>();
          let cursor = 0;
          let stop = false;
          let failedSha: string | null = null;
          let failedError: unknown;
          const workerCount = Math.min(pendingArtifacts.length, this.uploadConcurrency);
          const worker = async (): Promise<void> => {
            while (!stop && current() && this.isConnected()) {
              const idx = cursor++;
              if (idx >= pendingArtifacts.length) return;
              const sha = pendingArtifacts[idx]!;
              const res = await this.uploadSingleDigest(frame, sha, skipHead, current);
              if (res.outcome === 'ok') {
                completed.add(sha);
              } else if (res.outcome === 'deferred') {
                deferred = true;
                stop = true;
                return;
              } else if (res.outcome === 'failed') {
                if (failedSha === null) {
                  failedSha = sha;
                  failedError = res.error;
                }
                stop = true;
                return;
              } else {
                stop = true;
                return;
              }
            }
          };
          await Promise.all(Array.from({ length: workerCount }, () => worker()));

          const donePrefix = batch.digests.slice(0, batch.next);
          const completedList: string[] = [];
          const remainingList: string[] = [];
          for (const sha of pendingArtifacts) {
            if (completed.has(sha)) completedList.push(sha);
            else remainingList.push(sha);
          }
          const trailing = batch.digests.slice(artifactEnd);
          batch.digests = [...donePrefix, ...completedList, ...remainingList, ...trailing];
          batch.next = donePrefix.length + completedList.length;

          if (deferred || !current() || !this.isConnected()) return;
          if (failedSha !== null) {
            void this.emitCompletionUploadFailure(frame, failedSha, failedError);
            return;
          }
        }

        // Phase B: upload final outputSha256 after all artifact digests are safely present on Gateway.
        while (batch.next < batch.digests.length) {
          const sha = batch.digests[batch.next]!;
          const res = await this.uploadSingleDigest(frame, sha, skipHead, current);
          if (res.outcome === 'ok') {
            batch.next++;
            continue;
          }
          if (!current() || !this.isConnected()) return;
          if (res.outcome === 'deferred') {
            deferred = true;
            return;
          }
          if (res.outcome === 'failed') {
            void this.emitCompletionUploadFailure(frame, sha, res.error);
            return;
          }
          return;
        }

        if (!current()) return;
        this.uploads.delete(frame);
        try {
          await this.checkpointAsync(frame, { durable: false });
        } catch {
          process.emitWarning('Will repeat CAS uploads on restart');
        }
      } finally {
        this.uploading.delete(frame);
        if (deferred && current() && this.isConnected()) {
          void this.checkpointAsync(frame, { durable: false }).catch(() => {
            process.emitWarning('Will repeat CAS uploads on restart');
          });
          // The shared timer may have fired while another PUT held this lock.
          // Re-arm it for an extended deadline, or resume the remaining batch now.
          if (!this.deferUploads()) {
            queueMicrotask(() => { void this.deliverCompletion(frame); });
          }
        }
      }
    }
    if (!current() || !this.isConnected()) return;
    const conn = this.conn!;
    try {
      if (frame.outcome === 'cancelled' && frame.error === TURN_BUSY_REASON &&
          !this.lastHelloAck?.features?.includes(TURN_BUSY_FEATURE)) {
        // Older gateways accept a capacity NACK even after the initial ACK.
        const { turnId, leaseEpoch } = frame;
        conn.send(encodeFrame({ type: 'turn.ack', turnId, leaseEpoch, accepted: false, reason: 'no_capacity', ts: Date.now() }));
        // A NACK has no receipt. Confirm its cancelled lease idempotently so the
        // checkpoint survives a disconnect until the matching complete_ack.
        conn.send(encodeFrame({ type: 'turn.complete', turnId, leaseEpoch, outcome: 'cancelled', ts: Date.now() }));
        return;
      }
      conn.send(encodeFrame(frame));
    } catch { this.forceReconnect('completion_send_error'); }
  }

  private evictPendingCompletion(turnId: string, leaseEpoch?: number, allowTerminal = false): void {
    const pending = this.pendingCompletions.get(turnId);
    if (!pending || !allowTerminal) return;
    if (leaseEpoch !== undefined) {
      if (pending.leaseEpoch <= leaseEpoch) {
        this.forgetCompletion(turnId);
      }
      return;
    }
    this.forgetCompletion(turnId);
  }

  private handleUnsupportedVersion(conn: TransportConnection, detail?: string): void {
    if (this.conn !== conn) return;
    this.unsupportedVersion = true;
    this.resetDisconnectedTransport();
    try {
      if (conn.isOpen()) conn.close(1008, 'unsupported_protocol_version');
    } catch { /* ignore */ }
    const cleanDetail =
      typeof detail === 'string' && detail.trim() && detail.trim() !== 'unsupported_protocol_version'
        ? `: ${detail.trim()}`
        : '';
    const verErr = Object.assign(
      new Error(`Protocol version mismatch (unsupported_protocol_version)${cleanDetail}`),
      { code: 'UNSUPPORTED_VERSION' as const, reason: 'unsupported_protocol_version' as const },
    );
    const waiters = this.connectWaiters;
    this.connectWaiters = [];
    for (const w of waiters) {
      if (w.timer) clearTimeout(w.timer);
      w.reject(verErr);
    }
    const retryDelayMs = !this.closed && !this.reconnectDisabled ? this.scheduleReconnect() : undefined;
    this.opts.onDisconnected?.('unsupported_protocol_version', retryDelayMs);
  }

  private handleMessage(conn: TransportConnection, raw: string): void {
    if (this.conn !== conn) return;
    let parsedRaw: Record<string, unknown> | null = null;
    let frame: NodeProtocolFrame;
    try {
      parsedRaw = JSON.parse(raw) as Record<string, unknown>;
      frame = decodeFrame(raw);
    } catch (err) {
      if (err instanceof ProtocolValidationError && err.code === 'UNSUPPORTED_VERSION') {
        this.handleUnsupportedVersion(conn, err.message);
      }
      return;
    }
    if (this.handshakeComplete) this.heartbeat.onMessageReceived();
    for (const fn of this.notifyListeners) fn(frame);

    if (frame.type === 'control.hello_ack') {
      this.clearHelloAckTimer();
      const isTransportReconnect = this.hasConnectedOnce && this.disconnectedSinceLastHelloAck;
      if (!this.handshakeComplete) this.connectedAt = this.now();
      this.handshakeComplete = true; this.lastHelloAck = frame;
      this.hasConnectedOnce = true;
      this.disconnectedSinceLastHelloAck = false;
      this.superseded = false;
      this.unsupportedVersion = false;
      if (isTransportReconnect) {
        const casBaseUrl = deriveCasBaseUrlFromWsUrl(this.opts.url);
        if (casBaseUrl) notifyCasHttpTransportReconnected(casBaseUrl, this.nodeId, 'ws_reconnected');
        this.opts.casHttpClient?.notifyTransportReconnected('ws_reconnected');
      }
      this.heartbeat.onConnected(frame.heartbeatIntervalMs);
      if (this.manifestRev !== undefined && this.manifestRev !== this.lastSentManifestRev) {
        void this.flushHeartbeat({ immediate: true, includeManifest: true }).catch(() => false);
      } else if (!this.degraded && this.manifestRev === this.lastSentManifestRev) {
        this.hadDegradedManifestOverlay = false;
      }
      for (const d of frame.reconciledLeases) {
        this.opts.onReconcileDirective?.(d);
        if (d.action === 'cancel_stale') {
          this.cancelLocalTurn(d.turnId, d.leaseEpoch, d.reason ?? 'cancel_stale', true);
          this.evictPendingCompletion(d.turnId, d.leaseEpoch, isTerminalCompletionReason(d.reason));
        }
      }
      for (const active of this.activeTurns.values()) {
        if (!active.grace) continue;
        if (frame.reconciledLeases.some(
          (d) => d.turnId === active.turnId && d.leaseEpoch === active.leaseEpoch && d.action === 'continue',
        )) {
          clearTimeout(active.grace.timer);
          active.grace = undefined;
        }
      }
      for (const c of this.pendingCompletions.values()) {
        if (!this.isConnected()) break;
        void this.deliverCompletion(c);
      }
      this.opts.onConnected?.(frame);
      const waiters = this.connectWaiters; this.connectWaiters = [];
      for (const w of waiters) { if (w.timer) clearTimeout(w.timer); w.resolve(frame); }
    } else if (frame.type === 'control.heartbeat_ack') {
      this.heartbeat.onHeartbeatAck(true);
    } else if (frame.type === 'protocol.error') {
      if (frame.code === 'UNSUPPORTED_VERSION') {
        this.handleUnsupportedVersion(conn, frame.message);
        return;
      }
      if (frame.code === 'HEARTBEAT_FAILED') {
        this.heartbeat.onHeartbeatAck(false);
      } else if (isTerminalCompletionReason(frame.code) && typeof parsedRaw?.turnId === 'string') {
        this.evictPendingCompletion(parsedRaw.turnId, typeof parsedRaw.leaseEpoch === 'number' ? parsedRaw.leaseEpoch : undefined, true);
      }
    } else if (frame.type === 'turn.complete_ack') {
      const allowEpochless = frame.accepted !== false || isTerminalCompletionReason(frame.reason);
      this.evictPendingCompletion(frame.turnId, frame.leaseEpoch, allowEpochless);
    } else if (frame.type === 'turn.assign') {
      this.handleTurnAssign(conn, frame);
    } else if (frame.type === 'turn.cancel') {
      this.cancelLocalTurn(frame.turnId, frame.leaseEpoch, frame.reason);
      this.evictPendingCompletion(frame.turnId, frame.leaseEpoch, isTerminalCompletionReason(frame.reason));
    } else if (frame.type === 'workspace.cleanup') {
      void Promise.resolve(this.opts.onWorkspaceCleanup?.(frame)).catch(() => {});
    }
  }

  private sendNack(conn: TransportConnection, f: TurnAssignFrame, reason: string): void {
    try {
      conn.send(encodeFrame({ type: 'turn.ack', turnId: f.turnId, leaseEpoch: f.leaseEpoch, accepted: false, reason, ts: Date.now() }));
    } catch {
      this.forceReconnect('turn_ack_send_error');
    }
  }

  private handleTurnAssign(conn: TransportConnection, frame: TurnAssignFrame): void {
    if (!this.handshakeComplete) return this.sendNack(conn, frame, 'handshake_incomplete');
    if (this.draining) return this.sendNack(conn, frame, 'node_draining');
    try { validateActionScopeText(frame.actionScope); } catch { return this.sendNack(conn, frame, 'invalid_action_scope'); }

    const pending = this.pendingCompletions.get(frame.turnId);
    if (pending && pending.leaseEpoch >= frame.leaseEpoch) return this.sendNack(conn, frame, 'already_completing');
    if (pending) this.forgetCompletion(frame.turnId);

    const existing = this.activeTurns.get(frame.turnId);
    if (existing) {
      if (existing.leaseEpoch >= frame.leaseEpoch) return this.sendNack(conn, frame, 'already_running');
      existing.abortController.abort('stale_epoch');
      return this.sendNack(conn, frame, 'already_running_draining');
    }

    if (frame.actorId && this.legacyBusyActors.has(frame.actorId) && !this.lastHelloAck?.features?.includes(TURN_BUSY_FEATURE)) {
      return this.sendNack(conn, frame, 'no_capacity');
    }
    const effectiveRuntime = this.getRuntimes().find((r) => r.agentType === frame.agentType);
    const staticRuntime = this.opts.getRuntimes ? undefined : this.runtimes.find((r) => r.agentType === frame.agentType);
    if (!effectiveRuntime || effectiveRuntime.health === 'unavailable' || effectiveRuntime.availableConcurrency < 1) {
      return this.sendNack(conn, frame, 'no_capacity');
    }

    if (staticRuntime) staticRuntime.availableConcurrency -= 1;
    this.pendingDispatchCountByAgent.set(frame.agentType, (this.pendingDispatchCountByAgent.get(frame.agentType) ?? 0) + 1);
    const abortController = new AbortController();
    const active: ActiveTurnRecord = {
      turnId: frame.turnId, leaseEpoch: frame.leaseEpoch, agentType: frame.agentType, abortController,
      slotReleased: false, pendingReleased: false, staleCancelled: false,
      ...(frame.worktreeLeaseId ? { worktreeLeaseId: frame.worktreeLeaseId } : {}),
    };
    this.activeTurns.set(frame.turnId, active);
    try {
      conn.send(encodeFrame({ type: 'turn.ack', turnId: frame.turnId, leaseEpoch: frame.leaseEpoch, accepted: true, ts: Date.now() }));
    } catch {
      if (this.activeTurns.get(frame.turnId) === active) this.activeTurns.delete(frame.turnId);
      this.releaseSlot(active);
      this.forceReconnect('turn_ack_send_error');
      return;
    }

    void Promise.resolve()
      .then(() => {
        if (this.closed) { this.releasePendingDispatch(active); return { outcome: 'cancelled' as const }; }
        try { return this.opts.onTurn(frame, abortController.signal); }
        finally { this.releasePendingDispatch(active); }
      })
      .then(
        (res) => this.finishLocalTurn(frame, active, res),
        (err: unknown) => this.finishLocalTurn(frame, active, {
          outcome: abortController.signal.aborted ? 'cancelled' : 'error',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
  }

  private releasePendingDispatch(a: ActiveLocalTurn): void {
    if (a.pendingReleased) return;
    a.pendingReleased = true;
    const prev = this.pendingDispatchCountByAgent.get(a.agentType) ?? 0;
    if (prev <= 1) this.pendingDispatchCountByAgent.delete(a.agentType);
    else this.pendingDispatchCountByAgent.set(a.agentType, prev - 1);
  }

  private releaseSlot(a: ActiveLocalTurn): void {
    this.releasePendingDispatch(a);
    if (a.slotReleased) return;
    a.slotReleased = true;
    if (!this.opts.getRuntimes) {
      const rt = this.runtimes.find((r) => r.agentType === a.agentType);
      if (rt && rt.availableConcurrency < rt.maxConcurrency) rt.availableConcurrency += 1;
    }
  }

  private finishLocalTurn(assign: TurnAssignFrame, active: ActiveTurnRecord, res: TurnExecutionOutcome): void {
    if (this.activeTurns.get(active.turnId) === active) this.activeTurns.delete(active.turnId);
    if (active.grace) {
      clearTimeout(active.grace.timer);
      active.grace = undefined;
    }
    this.releaseSlot(active);
    if (this.closed || active.staleCancelled) return;
    const rawRuntime =
      res.runtimeId?.trim() ||
      (assign.agentType !== 'default' ? assign.agentType : '');
    const resolvedRuntimeId = rawRuntime ? remoteRuntimeId(rawRuntime) : '';
    const isAuthRequired =
      res.outcome === 'error' &&
      (res.telemetry?.exitAttribution === 'AUTH_REQUIRED' || /^AUTH_REQUIRED(?::|$)/i.test(res.error?.trim() ?? ''));
    if (isAuthRequired && resolvedRuntimeId) {
      this.authQuarantinedRuntimes.set(resolvedRuntimeId, this.now() + DEFAULT_CLI_AUTH_CACHE_TTL_MS);
      void this.markDegraded(
        `AUTH_REQUIRED:${resolvedRuntimeId}`,
        [`cli:${resolvedRuntimeId}`, `cli-auth:${resolvedRuntimeId}`],
        { immediate: true },
      ).catch(() => false);
    } else if (res.outcome === 'ok' && resolvedRuntimeId && this.authQuarantinedRuntimes.has(resolvedRuntimeId)) {
      this.clearDegraded([`cli:${resolvedRuntimeId}`, `cli-auth:${resolvedRuntimeId}`]);
      void this.flushHeartbeat({ includeManifest: true, immediate: true }).catch(() => false);
    }
    let { frame: complete } = buildSafeTurnCompleteFrame(assign, res);
    if (this.uploadOutput && complete.outputSha256) {
      const seen = new Set<string>();
      const digests: string[] = [];
      for (const sha of res.artifactDigests ?? []) {
        if (sha !== complete.outputSha256 && !seen.has(sha)) {
          seen.add(sha);
          digests.push(sha);
        }
      }
      digests.push(complete.outputSha256);
      this.uploads.set(complete, {
        digests,
        next: 0,
        ...(res.artifactPaths ? { artifactPaths: res.artifactPaths } : {}),
      });
    }
    // Throttle re-admission, never the first NACK: reconnect can fence a
    // released kernel claim before a delayed completion reaches the gateway.
    const actorId = assign.actorId;
    if (actorId && res.outcome === 'busy' && !this.lastHelloAck?.features?.includes(TURN_BUSY_FEATURE)) {
      this.legacyBusyActors.add(actorId);
      setTimeout(() => this.legacyBusyActors.delete(actorId), LEGACY_BUSY_RETRY_FLOOR_MS).unref();
    }
    this.pendingCompletions.set(assign.turnId, complete);
    if (this.completionDir) {
      this.pendingCheckpointFrames.add(complete);
      void this.persistInitialCompletionAndDeliver(assign, complete);
      return;
    }
    void this.deliverCompletion(complete);
  }

  private async persistInitialCompletionAndDeliver(
    assign: TurnAssignFrame,
    initial: TurnCompleteFrame,
  ): Promise<void> {
    let frame = initial;
    try {
      await this.checkpointAsync(frame, { durable: true });
    } catch {
      this.uploads.delete(frame);
      if (this.pendingCompletions.get(assign.turnId) !== frame) return;
      frame = buildSafeTurnCompleteFrame(assign, {
        outcome: 'error',
        error: 'completion_checkpoint_failed',
      }).frame;
      this.pendingCompletions.set(assign.turnId, frame);
    } finally {
      this.pendingCheckpointFrames.delete(initial);
    }
    if (this.pendingCompletions.get(assign.turnId) !== frame) return;
    void this.deliverCompletion(frame);
  }

  private resolveWorktreeDisconnectGraceMs(): number | undefined {
    const override = this.opts.worktreeDisconnectGraceMs;
    if (override !== undefined) {
      return Number.isFinite(override) && override > 0 ? Math.max(1, Math.floor(override)) : undefined;
    }
    const ms = this.lastHelloAck?.graceDisconnectMs;
    return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.floor(ms)) : undefined;
  }

  private expireWorktreeTurn(active: ActiveTurnRecord): void {
    if (this.activeTurns.get(active.turnId) !== active) return;
    this.cancelLocalTurn(active.turnId, active.leaseEpoch, 'transport_disconnected', true);
    // An in-flight hello may already have advertised this now-expired lease.
    if (this.conn && !this.handshakeComplete) this.forceReconnect('worktree_turn_grace_expired');
  }

  private suspendWorktreeTurns(): void {
    const ms = this.resolveWorktreeDisconnectGraceMs();
    if (!ms) return;
    for (const active of this.activeTurns.values()) {
      if (!active.worktreeLeaseId || active.grace || active.abortController.signal.aborted) continue;
      const timer = setTimeout(() => this.expireWorktreeTurn(active), ms);
      timer.unref?.();
      active.grace = { timer, expiresAt: this.now() + ms };
    }
  }

  private cancelLocalTurn(turnId: string, leaseEpoch: number, reason: string, markStale = false): void {
    const a = this.activeTurns.get(turnId);
    if (a && a.leaseEpoch === leaseEpoch) {
      if (a.grace) {
        clearTimeout(a.grace.timer);
        a.grace = undefined;
      }
      if (markStale) a.staleCancelled = true;
      a.abortController.abort(reason);
    }
  }

  sendCapabilityHeartbeat(opts: {
    capabilities?: readonly string[]; manifestRev?: number; capabilityManifest?: Record<string, unknown>;
    status?: 'online' | 'draining'; drainReason?: string; timeoutMs?: number;
  } = {}): Promise<boolean> {
    return this.sendCapabilityHeartbeatInternal(opts, true);
  }

  private sendCapabilityHeartbeatInternal(
    opts: {
      capabilities?: readonly string[]; manifestRev?: number; capabilityManifest?: Record<string, unknown>;
      status?: 'online' | 'draining'; drainReason?: string; timeoutMs?: number;
    },
    persistManifest: boolean,
  ): Promise<boolean> {
    const nextDraining = opts.status === 'draining' ? true : opts.status === 'online' ? false : this.draining;
    const nextNodeStatus = opts.status !== undefined ? opts.status : this.nodeStatus;
    const nextDrainReason = opts.status === 'online' ? undefined : opts.drainReason !== undefined ? (opts.drainReason.trim() || undefined) : this.drainReason;
    const effectiveStatus = opts.status ?? (nextDraining ? 'draining' : nextNodeStatus);
    const effectiveDrainReason = effectiveStatus === 'draining' ? (opts.drainReason?.trim() || nextDrainReason) : undefined;
    const nextCapabilities = opts.capabilities !== undefined ? [...opts.capabilities] : undefined;
    const wireCapabilities = nextCapabilities !== undefined ? this.buildEffectiveCapabilities(nextCapabilities) : undefined;
    const baseManifest = opts.capabilityManifest !== undefined ? structuredClone(opts.capabilityManifest) : undefined;
    let wireManifest: Record<string, unknown> | undefined;
    let encoded: string;
    try {
      // Preserve protocol-level rejection for caller-supplied manifests before
      // the outbound guard redacts the effective copy used on the wire.
      if (baseManifest !== undefined) {
        encodeFrame(buildHeartbeatFrame({
          nodeId: this.nodeId,
          runtimes: [],
          activeLeases: [],
          capabilityManifest: baseManifest,
        }));
      }
      wireManifest = persistManifest
        ? (baseManifest !== undefined ? this.buildEffectiveManifestForHeartbeat(baseManifest) : undefined)
        : baseManifest;
      encoded = encodeFrame(buildHeartbeatFrame({
        nodeId: this.nodeId, runtimes: this.getRuntimes(), activeLeases: this.getActiveLeaseTokens(),
        features: this.buildEffectiveFeatures(this.opts.getFeatures?.()),
        status: effectiveStatus, drainReason: effectiveDrainReason, capabilities: wireCapabilities,
        manifestRev: opts.manifestRev, capabilityManifest: wireManifest,
      }));
    } catch (err) { return Promise.reject(err); }
    if (persistManifest && nextCapabilities !== undefined) this.capabilities = nextCapabilities;
    if (opts.manifestRev !== undefined) this.manifestRev = opts.manifestRev;
    if (persistManifest && baseManifest !== undefined) this.capabilityManifest = baseManifest;
    this.draining = nextDraining; this.nodeStatus = nextNodeStatus; this.drainReason = nextDrainReason;
    return this.heartbeat.dispatchHeartbeatAndWait(encoded, opts.timeoutMs ?? 5_000, opts.manifestRev);
  }

  private buildEffectiveManifestForHeartbeat(baseOverride?: Record<string, unknown>): Record<string, unknown> | undefined {
    this.pruneExpiredAuthQuarantines();
    const manifest = buildEffectiveManifest({
      source: baseOverride !== undefined ? baseOverride : this.capabilityManifest,
      degraded: this.degraded,
      degradedReason: this.degradedReason,
      degradedCapabilities: this.degradedCapabilities,
      emitEmptyOnClear: this.hadDegradedManifestOverlay && !this.degraded && baseOverride === undefined && this.capabilityManifest === undefined,
    });
    if (manifest && this.authQuarantinedRuntimes.size > 0 && manifest.turnCapabilities && typeof manifest.turnCapabilities === 'object') {
      const grants = manifest.turnCapabilities as Record<string, unknown>;
      manifest.turnCapabilities = Object.fromEntries(
        Object.entries(grants).filter(([id]) => !this.isRuntimeAuthQuarantined(id)),
      );
    }
    return manifest;
  }

  flushHeartbeat(opts: FlushHeartbeatOptions = {}): Promise<boolean> {
    return this.heartbeat.scheduleFlush(opts, (runOpts) => {
      if (!runOpts.includeManifest) return this.sendHeartbeatNow(runOpts.status, runOpts.drainReason, runOpts.timeoutMs);
      const manifest = this.buildEffectiveManifestForHeartbeat();
      return this.sendCapabilityHeartbeatInternal({
        ...(this.capabilities !== undefined ? { capabilities: this.capabilities } : {}),
        ...(this.manifestRev !== undefined ? { manifestRev: this.manifestRev } : {}),
        ...(manifest !== undefined ? { capabilityManifest: manifest } : {}),
        ...(runOpts.status !== undefined ? { status: runOpts.status } : {}),
        ...(runOpts.drainReason !== undefined ? { drainReason: runOpts.drainReason } : {}),
        ...(runOpts.timeoutMs !== undefined ? { timeoutMs: runOpts.timeoutMs } : {}),
      }, false);
    });
  }

  sendHeartbeatNow(status?: 'online' | 'draining', timeoutMs?: number): Promise<boolean>;
  sendHeartbeatNow(status: 'online' | 'draining' | undefined, drainReason: string | undefined, timeoutMs?: number): Promise<boolean>;
  sendHeartbeatNow(status?: 'online' | 'draining', drainReasonOrTimeout?: string | number, timeoutMsArg = 5_000): Promise<boolean> {
    const drainReason = typeof drainReasonOrTimeout === 'string' ? drainReasonOrTimeout : undefined;
    const timeoutMs = typeof drainReasonOrTimeout === 'number' ? drainReasonOrTimeout : timeoutMsArg;
    if (status === 'draining') { this.draining = true; this.nodeStatus = 'draining'; if (drainReason !== undefined) this.drainReason = drainReason.trim() || undefined; }
    else if (status === 'online') { this.draining = false; this.nodeStatus = 'online'; this.drainReason = undefined; }
    else if (drainReason !== undefined) { this.drainReason = drainReason.trim() || undefined; }
    if (!this.isConnected() || !this.conn) return Promise.resolve(false);
    const effectiveStatus = status ?? (this.draining ? 'draining' : this.nodeStatus);
    const effectiveDrainReason = effectiveStatus === 'draining' ? (drainReason?.trim() || this.drainReason) : undefined;
    let encoded: string;
    try {
      encoded = encodeFrame(buildHeartbeatFrame({
        nodeId: this.nodeId, runtimes: this.getRuntimes(), activeLeases: this.getActiveLeaseTokens(),
        features: this.buildEffectiveFeatures(this.opts.getFeatures?.()),
        status: effectiveStatus, drainReason: effectiveDrainReason,
      }));
    } catch { return Promise.resolve(false); }
    return this.heartbeat.dispatchHeartbeatAndWait(encoded, timeoutMs);
  }

  private resetDisconnectedTransport(): void {
    this.stopWsPing?.(); this.stopWsPing = undefined;
    if (this.hasConnectedOnce || this.conn !== null) {
      this.disconnectedSinceLastHelloAck = true;
    }
    // A successful hello alone can be part of a rapid disconnect loop.
    if (this.handshakeComplete && this.now() - this.connectedAt >= STABLE_CONNECTION_MS) {
      this.reconnectAttempt = 0;
    }
    this.clearHelloAckTimer();
    this.suspendWorktreeTurns();
    this.conn = null; this.handshakeComplete = false; this.lastHelloAck = null; this.lastSentManifestRev = undefined;
    this.heartbeat.resetTransport();
  }

  private forceReconnect(reason: string, immediate = false): void {
    const conn = this.conn;
    if (!conn) return;
    this.resetDisconnectedTransport();
    try {
      if (conn.destroy) conn.destroy(reason);
      else conn.close(1001, reason);
    } catch { /* ignore */ }
    this.opts.onDisconnected?.(reason);
    if (!this.closed && !this.reconnectDisabled) {
      if (immediate) {
        this.clearReconnectTimer();
        void this.establishConnection();
      } else {
        this.scheduleReconnect();
      }
    }
  }

  private scheduleReconnect(): number | undefined {
    if (this.closed || this.reconnectDisabled || this.reconnectTimer !== null) return;
    const extraSteps = this.unsupportedVersion
      ? UNSUPPORTED_VERSION_BACKOFF_STEPS
      : this.superseded
        ? SUPERSEDED_BACKOFF_STEPS
        : 0;
    const attempt = this.reconnectAttempt + extraSteps;
    const delay = computeReconnectDelayMs(attempt, this.opts.reconnectBaseMs, this.opts.reconnectMaxMs);
    this.reconnectAttempt += 1;
    // Keep the reconnect timer ref'd while the client is active so standalone CLI processes
    // (e.g. `leaf node connect` in remote-cas mode) stay alive across disconnects instead of
    // exiting with Node exit code 13 (`Detected unsettled top-level await`). `close()` and
    // `disableReconnect()` clear this timer cleanly on shutdown or fatal revocation.
    this.reconnectTimer = setTimeout(() => {
      this.clearReconnectTimer();
      void this.establishConnection();
    }, delay);
    // Heartbeat watchdogs stop while offline. A suspended timer can still have most
    // of its backoff left when the wall clock advances across sleep.
    if (delay > BACKOFF_WAKE_PROBE_MS) {
      let lastTick = this.now();
      this.backoffWakeProbe = setInterval(() => {
        const now = this.now();
        if (now - lastTick > BACKOFF_WAKE_PROBE_MS + BACKOFF_WAKE_DRIFT_MS) {
          this.notifySystemWake('clock_jump_sleep');
        }
        lastTick = now;
      }, BACKOFF_WAKE_PROBE_MS);
      this.backoffWakeProbe.unref?.();
    }
    return delay;
  }

  async close(reason = 'node_shutdown'): Promise<void> {
    this.closed = true; this.connectStarted = false; this.lastSentManifestRev = undefined;
    this.abortHandshake(reason);
    this.stopWsPing?.(); this.stopWsPing = undefined;
    this.clearHelloAckTimer();
    this.heartbeat.close();
    this.clearReconnectTimer();
    clearTimeout(this.uploadRetryTimer);
    this.uploadRetryTimer = undefined;
    const waiters = this.connectWaiters; this.connectWaiters = [];
    for (const w of waiters) { if (w.timer) clearTimeout(w.timer); w.reject(new Error('LeafNodeClient closed')); }
    for (const a of this.activeTurns.values()) {
      if (a.grace) { clearTimeout(a.grace.timer); a.grace = undefined; }
      a.abortController.abort(reason);
      this.releaseSlot(a);
    }
    this.activeTurns.clear(); this.pendingDispatchCountByAgent.clear(); this.pendingCompletions.clear();
    if (this.conn) {
      const c = this.conn; this.conn = null; this.handshakeComplete = false; this.lastHelloAck = null;
      c.close(1001, reason);
    }
    if (this.checkpointQueues.size > 0) {
      await Promise.allSettled([...this.checkpointQueues.values()]);
    }
  }
}

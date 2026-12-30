// Execution Node outbound-only WSS reverse-connect client (Route A Milestone A1).

import { deriveCasBaseUrlFromWsUrl, notifyCasHttpTransportReconnected } from '../cas-http-client.ts';
import { sanitizeTurnProgressPayload } from '../guardrails/outbound-redaction-guard.ts';
import {
  ProtocolValidationError,
  decodeFrame,
  encodeFrame,
  type ActiveLeaseToken,
  type ControlHelloAckFrame,
  type NodeProtocolFrame,
  type RuntimeCapability,
  type TurnAssignFrame,
  type TurnCompleteFrame,
  type TurnProgressFrame,
  type TurnTelemetry,
} from '../protocol.ts';
import type { NodeWebSocketConnection, TransportConnection } from '../rfc6455.ts';
import {
  type NodeHeartbeatController,
  isTerminalCompletionReason,
  type ActiveLocalTurn,
  type FlushHeartbeatOptions,
} from '../wss-client-protocol.ts';
import { ClientCapabilities } from './capabilities.ts';
import { CompletionDelivery } from './completion-delivery.ts';
import { CompletionRecovery } from './completion-recovery.ts';
import type { ActiveTurnRecord, ClientHost, CompletionUploadOptions, LeafNodeClientOptions, TurnExecutionOutcome } from './contracts.ts';
import { LocalTurns } from './local-turns.ts';
import { ClientTransport } from './transport.ts';

export type { CompletionUploadOptions, FlushHeartbeatOptions, LeafNodeClientOptions, TurnExecutionOutcome } from './contracts.ts';

export class LeafNodeClient {
  readonly nodeId: string;
  private readonly opts: LeafNodeClientOptions;
  private readonly now: () => number;
  private readonly heartbeat: NodeHeartbeatController;
  private conn: NodeWebSocketConnection | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly notifyListeners = new Set<(frame: NodeProtocolFrame) => void>();
  private readonly profile: ClientCapabilities;
  private readonly transport: ClientTransport;
  private readonly recovery: CompletionRecovery;
  private readonly delivery: CompletionDelivery;
  private readonly turns: LocalTurns;

  constructor(opts: LeafNodeClientOptions) {
    if (!opts.nodeId?.trim()) throw new Error('LeafNodeClient requires a non-empty nodeId');
    if (!opts.url?.trim()) throw new Error('LeafNodeClient requires a non-empty url');
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.nodeId = opts.nodeId;
    const client = this;
    const host: ClientHost = {
      nodeId: this.nodeId,
      opts,
      now: this.now,
      get conn() { return client.conn; },
      set conn(value) { client.conn = value; },
      get reconnectTimer() { return client.reconnectTimer; },
      set reconnectTimer(value) { client.reconnectTimer = value; },
      get closed() { return client.transport.closed; },
      get connecting() { return client.transport.connecting; },
      get handshakeComplete() { return client.transport.handshakeComplete; },
      get lastHelloAck() { return client.transport.lastHelloAck; },
      isConnected: (...args) => this.isConnected(...args),
      getActiveLeaseTokens: (...args) => this.getActiveLeaseTokens(...args),
      getRuntimes: (...args) => this.getRuntimes(...args),
      pendingDispatchCountByAgent: new Map(),
      forceReconnect: (...args) => this.forceReconnect(...args),
      handleMessage: (...args) => this.handleMessage(...args),
      notifySystemWake: (...args) => this.notifySystemWake(...args),
      suspendWorktreeTurns: (...args) => this.suspendWorktreeTurns(...args),
      sendHeartbeatNow: (...args) => this.sendHeartbeatNow(...args),
      flushHeartbeat: (...args) => this.flushHeartbeat(...args),
      markDegraded: (...args) => this.markDegraded(...args),
      clearDegraded: (...args) => this.clearDegraded(...args),
      expireWorktreeTurns: (now) => this.turns.expireWorktreeTurns(now),
    };
    this.profile = new ClientCapabilities(host);
    this.heartbeat = this.profile.heartbeat;
    this.transport = new ClientTransport(host, this.profile);
    this.recovery = new CompletionRecovery(host);
    this.delivery = new CompletionDelivery(host, this.recovery);
    this.turns = new LocalTurns(host, this.profile, this.recovery, this.delivery);
  }

  get handshakeComplete(): boolean { return this.transport.handshakeComplete; }
  set handshakeComplete(value: boolean) { this.transport.handshakeComplete = value; }
  isConnected(): boolean { return this.transport.handshakeComplete && this.conn !== null && this.conn.isOpen(); }
  isDraining(): boolean { return this.profile.isDraining(); }
  markDegraded(reason: string, capabilities?: readonly string[], opts: { immediate?: boolean; timeoutMs?: number } = {}): Promise<boolean> {
    return this.profile.markDegraded(reason, capabilities, opts);
  }
  clearDegraded(capabilities?: readonly string[]): void { return this.profile.clearDegraded(capabilities); }
  private pruneExpiredAuthQuarantines(): void { return this.profile.pruneExpiredAuthQuarantines(); }
  private isRuntimeAuthQuarantined(agentType: string): boolean {
    return this.profile.isRuntimeAuthQuarantined(agentType);
  }
  private buildEffectiveCapabilities(baseCaps: readonly string[] | undefined): string[] | undefined {
    return this.profile.buildEffectiveCapabilities(baseCaps);
  }
  private buildEffectiveFeatures(baseFeatures: readonly string[] | undefined): string[] | undefined {
    return this.profile.buildEffectiveFeatures(baseFeatures);
  }
  setDraining(draining: boolean, drainReason?: string): void {
    return this.profile.setDraining(draining, drainReason);
  }
  getRuntimes(): RuntimeCapability[] { return this.profile.getRuntimes(); }
  updateCapabilities(update: { capabilities?: readonly string[]; manifestRev?: number; capabilityManifest?: Record<string, unknown> }): void {
    return this.profile.updateCapabilities(update);
  }
  getPendingDispatchCount(agentType?: string): number { return this.turns.getPendingDispatchCount(agentType); }
  /** Turns whose local executor is still running. Completion delivery is tracked separately. */
  getActiveTurnCount(): number { return this.turns.getActiveTurnCount(); }
  /** Completed turns still flushing CAS and waiting for the gateway acknowledgement. */
  getPendingCompletionCount(): number {
    return this.recovery.pendingCompletions.size;
  }
  abortActiveTurns(reason = 'node_shutdown'): string[] { return this.turns.abortActiveTurns(reason); }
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
    for (const a of this.turns.activeTurns.values()) {
      if (a.staleCancelled && a.abortController.signal.aborted) continue;
      tokens.push({ turnId: a.turnId, leaseEpoch: a.leaseEpoch, state: 'running' });
    }
    for (const p of this.recovery.pendingCompletions.values()) {
      if (!this.turns.activeTurns.has(p.turnId)) tokens.push({ turnId: p.turnId, leaseEpoch: p.leaseEpoch, state: 'completing' });
    }
    return tokens;
  }

  async ensureConnected(timeoutMs = 15_000): Promise<ControlHelloAckFrame> {
    return this.isConnected() && this.transport.lastHelloAck ? this.transport.lastHelloAck : this.connect(timeoutMs);
  }

  connect(timeoutMs = 15_000): Promise<ControlHelloAckFrame> { return this.transport.connect(timeoutMs); }

  private clearHelloAckTimer(): void { return this.transport.clearHelloAckTimer(); }

  private clearReconnectTimer(): void { return this.transport.clearReconnectTimer(); }

  private abortHandshake(reason: string): void { return this.transport.abortHandshake(reason); }

  /** Prevents future automatic reconnects and cancels any pending reconnect timer without tearing down active turns. */
  disableReconnect(): void { return this.transport.disableReconnect(); }

  /**
   * Notifies the client that the host OS resumed from sleep/hibernation:
   * resets exponential reconnect backoff and immediately re-establishes the WSS transport
   * after fencing worktrees whose grace timer may have frozen during sleep.
   */
  notifySystemWake(reason = 'system_wake'): void { return this.transport.notifySystemWake(reason); }

  private buildConnectHeaders(): Record<string, string> { return this.transport.buildConnectHeaders(); }

  private async establishConnection(): Promise<void> { return this.transport.establishConnection(); }

  private completionPath(turnId: string): string { return this.recovery.completionPath(turnId); }

  /** Restore before hello so the server reconciles ownership before any CAS writes. */
  enableCompletionRecovery(
    root: string,
    upload?: (sha: string, opts?: { skipHead?: boolean }) => Promise<boolean>,
    opts?: CompletionUploadOptions,
  ): void { return this.recovery.enableCompletionRecovery(root, upload, opts); }

  private buildCheckpointPayload(frame: TurnCompleteFrame): string {
    return this.recovery.buildCheckpointPayload(frame);
  }

  private checkpointAsync(frame: TurnCompleteFrame, opts: { durable: boolean }): Promise<void> {
    return this.recovery.checkpointAsync(frame, opts);
  }

  private forgetCompletion(turnId: string): void { return this.recovery.forgetCompletion(turnId); }

  // The Gateway charges PUTs per node, including the final result. Pause all
  // batches together without blocking heartbeat, reconciliation or cancellation.
  private deferUploads(retryAfterMs?: number): boolean { return this.delivery.deferUploads(retryAfterMs); }

  private async emitCompletionUploadFailure(frame: TurnCompleteFrame, sha: string, cause?: unknown): Promise<void> {
    return this.delivery.emitCompletionUploadFailure(frame, sha, cause);
  }

  private async uploadSingleDigest(
    frame: TurnCompleteFrame,
    sha: string,
    skipHead: boolean,
    current: () => boolean,
  ): Promise<{ outcome: 'ok' | 'deferred' | 'aborted' } | { outcome: 'failed'; error?: unknown }> {
    return this.delivery.uploadSingleDigest(frame, sha, skipHead, current);
  }

  private async deliverCompletion(frame: TurnCompleteFrame): Promise<void> {
    return this.delivery.deliverCompletion(frame);
  }

  private evictPendingCompletion(turnId: string, leaseEpoch?: number, allowTerminal = false): void {
    return this.recovery.evictPendingCompletion(turnId, leaseEpoch, allowTerminal);
  }

  private handleUnsupportedVersion(conn: TransportConnection, detail?: string): void {
    return this.transport.handleUnsupportedVersion(conn, detail);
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
    if (this.transport.handshakeComplete) this.heartbeat.onMessageReceived();
    for (const fn of this.notifyListeners) fn(frame);

    if (frame.type === 'control.hello_ack') {
      const isTransportReconnect = this.transport.acceptHello(frame);
      if (isTransportReconnect) {
        const casBaseUrl = deriveCasBaseUrlFromWsUrl(this.opts.url);
        if (casBaseUrl) notifyCasHttpTransportReconnected(casBaseUrl, this.nodeId, 'ws_reconnected');
        this.opts.casHttpClient?.notifyTransportReconnected('ws_reconnected');
      }
      this.heartbeat.onConnected(frame.heartbeatIntervalMs);
      if (this.profile.manifestRev !== undefined && this.profile.manifestRev !== this.profile.lastSentManifestRev) {
        void this.flushHeartbeat({ immediate: true, includeManifest: true }).catch(() => false);
      } else if (!this.profile.degraded && this.profile.manifestRev === this.profile.lastSentManifestRev) {
        this.profile.hadDegradedManifestOverlay = false;
      }
      for (const d of frame.reconciledLeases) {
        this.opts.onReconcileDirective?.(d);
        if (d.action === 'cancel_stale') {
          this.cancelLocalTurn(d.turnId, d.leaseEpoch, d.reason ?? 'cancel_stale', true);
          this.evictPendingCompletion(d.turnId, d.leaseEpoch, isTerminalCompletionReason(d.reason));
        }
      }
      for (const active of this.turns.activeTurns.values()) {
        if (!active.grace) continue;
        if (frame.reconciledLeases.some(
          (d) => d.turnId === active.turnId && d.leaseEpoch === active.leaseEpoch && d.action === 'continue',
        )) {
          clearTimeout(active.grace.timer);
          active.grace = undefined;
        }
      }
      for (const c of this.recovery.pendingCompletions.values()) {
        if (!this.isConnected()) break;
        void this.deliverCompletion(c);
      }
      this.opts.onConnected?.(frame);
      this.transport.resolveWaiters(frame);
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
    return this.turns.sendNack(conn, f, reason);
  }

  private handleTurnAssign(conn: TransportConnection, frame: TurnAssignFrame): void {
    return this.turns.handleTurnAssign(conn, frame);
  }

  private releasePendingDispatch(a: ActiveLocalTurn): void { return this.turns.releasePendingDispatch(a); }

  private releaseSlot(a: ActiveLocalTurn): void { return this.turns.releaseSlot(a); }

  private finishLocalTurn(assign: TurnAssignFrame, active: ActiveTurnRecord, res: TurnExecutionOutcome): void {
    return this.turns.finishLocalTurn(assign, active, res);
  }

  private async persistInitialCompletionAndDeliver(
    assign: TurnAssignFrame,
    initial: TurnCompleteFrame,
  ): Promise<void> { return this.delivery.persistInitialCompletionAndDeliver(assign, initial); }

  private resolveWorktreeDisconnectGraceMs(): number | undefined {
    return this.turns.resolveWorktreeDisconnectGraceMs();
  }

  private expireWorktreeTurn(active: ActiveTurnRecord): void { return this.turns.expireWorktreeTurn(active); }

  private suspendWorktreeTurns(): void { return this.turns.suspendWorktreeTurns(); }

  private cancelLocalTurn(turnId: string, leaseEpoch: number, reason: string, markStale = false): void {
    return this.turns.cancelLocalTurn(turnId, leaseEpoch, reason, markStale);
  }

  sendCapabilityHeartbeat(opts: {
    capabilities?: readonly string[]; manifestRev?: number; capabilityManifest?: Record<string, unknown>;
    status?: 'online' | 'draining'; drainReason?: string; timeoutMs?: number;
  } = {}): Promise<boolean> { return this.profile.sendCapabilityHeartbeat(opts); }

  private sendCapabilityHeartbeatInternal(
    opts: {
      capabilities?: readonly string[]; manifestRev?: number; capabilityManifest?: Record<string, unknown>;
      status?: 'online' | 'draining'; drainReason?: string; timeoutMs?: number;
    },
    persistManifest: boolean,
  ): Promise<boolean> { return this.profile.sendCapabilityHeartbeatInternal(opts, persistManifest); }

  private buildEffectiveManifestForHeartbeat(baseOverride?: Record<string, unknown>): Record<string, unknown> | undefined {
    return this.profile.buildEffectiveManifestForHeartbeat(baseOverride);
  }

  flushHeartbeat(opts: FlushHeartbeatOptions = {}): Promise<boolean> { return this.profile.flushHeartbeat(opts); }

  sendHeartbeatNow(status?: 'online' | 'draining', timeoutMs?: number): Promise<boolean>;
  sendHeartbeatNow(status: 'online' | 'draining' | undefined, drainReason: string | undefined, timeoutMs?: number): Promise<boolean>;
  sendHeartbeatNow(status?: 'online' | 'draining', drainReasonOrTimeout?: string | number, timeoutMsArg = 5_000): Promise<boolean> {
    return this.profile.sendHeartbeatNow(status, drainReasonOrTimeout, timeoutMsArg);
  }

  private resetDisconnectedTransport(): void { return this.transport.resetDisconnectedTransport(); }

  private forceReconnect(reason: string, immediate = false): void {
    return this.transport.forceReconnect(reason, immediate);
  }

  private scheduleReconnect(): number | undefined { return this.transport.scheduleReconnect(); }

  async close(reason = 'node_shutdown'): Promise<void> {
    this.transport.stop(reason);
    this.delivery.stopRetry();
    this.transport.rejectWaiters();
    this.turns.close(reason);
    this.recovery.pendingCompletions.clear();
    if (this.conn) {
      const c = this.conn;
      this.conn = null;
      this.transport.handshakeComplete = false;
      this.transport.lastHelloAck = null;
      c.close(1001, reason);
    }
    if (this.recovery.checkpointQueues.size > 0) {
      await Promise.allSettled([...this.recovery.checkpointQueues.values()]);
    }
  }
}

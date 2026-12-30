// Control Plane reverse-connect WSS server (Route A Milestone A1).

import http from 'node:http';
import type { Duplex } from 'node:stream';
import { ConnectionMetrics } from '../../../platform/src/index.ts';
import {
  DEFAULT_GRACE_DISCONNECT_MS,
  LeaseStateMachine,
  isActiveLeaseState,
  type CancelTurnResult,
  type CompleteTurnMeta,
  type CompleteTurnResult,
  type LeaseTransitionEvent,
  type TurnLeaseRecord,
} from '../lease-state.ts';
import { encodeFrame } from '../protocol.ts';
import { Rfc6455ServerConnection, type TransportConnection } from '../rfc6455.ts';
import {
  cloneNode,
  type ConnectionAuthScope,
  type ControlPlaneWssServerOptions,
  type DispatchTurnRequest,
  type DispatchTurnResult,
  type RegisteredNodeState,
} from './contracts.ts';
import { buildTurnAssignFrame, validateDispatchTurnInput } from './dispatch-helpers.ts';
import { ReopenedLeases } from './reopened-leases.ts';
import type { SessionHost } from './session-state.ts';
import { attachSession } from './session.ts';
import { UpgradeGate } from './upgrade.ts';

export {
  DEFAULT_HELLO_TIMEOUT_MS,
  DEFAULT_MAX_INBOUND_QUEUE_BYTES,
  DEFAULT_MAX_INBOUND_QUEUE_FRAMES,
  DEFAULT_MAX_WS_CONNECTIONS,
  DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_MAX,
  DEFAULT_WS_AUTH_FAIL_RATE_LIMIT_WINDOW_MS,
  type ConnectionAuthScope,
  type ControlPlaneWssServerOptions,
  type DispatchTurnRequest,
  type DispatchTurnResult,
  type RegisteredNodeState,
} from './contracts.ts';

const MAX_DISCONNECTED_NODE_TOMBSTONES = 256;
const MAX_REVOCATION_EPOCH_ENTRIES = 1024;
const MAX_HELLO_SEQ_ENTRIES = 1024;

export class ControlPlaneWssServer {
  readonly connections = new ConnectionMetrics();
  readonly leaseMachine: LeaseStateMachine;
  private readonly ownsLeaseMachine: boolean;
  private readonly opts: ControlPlaneWssServerOptions;
  private readonly now: () => number;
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
  private readonly closeSchedulerByConn = new Map<TransportConnection, (reason: string) => void>();
  private readonly helloSeqByNode = new Map<string, number>();
  private readonly helloTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly idleTimers = new Set<ReturnType<typeof setInterval>>();
  private readonly sessionHost: SessionHost;
  private readonly upgrade: UpgradeGate;
  private readonly reopened: ReopenedLeases;

  constructor(opts: ControlPlaneWssServerOptions = {}) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
    this.ownsLeaseMachine = !opts.leaseMachine;
    this.leaseMachine = opts.leaseMachine ?? new LeaseStateMachine({ graceDisconnectMs: opts.graceDisconnectMs ?? DEFAULT_GRACE_DISCONNECT_MS });
    this.reopened = new ReopenedLeases(this.now, this.leaseMachine);
    const server = this;
    this.upgrade = new UpgradeGate({
      get closed() { return server.closed; },
      get revocationSeq() { return server.revocationSeq; },
      revocationEpochByNode: this.revocationEpochByNode,
      allConns: this.allConns,
      connections: this.connections,
      attachConnection: (...args) => this.attachConnection(...args),
    }, opts, this.now);
    this.sessionHost = {
      opts,
      now: this.now,
      get closed() { return server.closed; },
      connections: this.connections,
      leaseMachine: this.leaseMachine,
      reopened: this.reopened,
      nodes: this.nodes,
      activeConns: this.activeConns,
      helloAckedConns: this.helloAckedConns,
      activeOwnerConnByNode: this.activeOwnerConnByNode,
      allowedCapabilitiesByNode: this.allowedCapabilitiesByNode,
      connByOwnerId: this.connByOwnerId,
      connsByNode: this.connsByNode,
      revocationEpochByNode: this.revocationEpochByNode,
      allConns: this.allConns,
      closeSchedulerByConn: this.closeSchedulerByConn,
      helloSeqByNode: this.helloSeqByNode,
      helloTimers: this.helloTimers,
      idleTimers: this.idleTimers,
      reportInternalError: (...args) => this.reportInternalError(...args),
      invokeOnHelloAborted: (...args) => this.invokeOnHelloAborted(...args),
      trackNodeConn: (...args) => this.trackNodeConn(...args),
      untrackNodeConn: (...args) => this.untrackNodeConn(...args),
      pruneHelloSeqEntries: (...args) => this.pruneHelloSeqEntries(...args),
      pruneDisconnectedNodes: (...args) => this.pruneDisconnectedNodes(...args),
    };
  }

  private resolveMaxConnections(): number { return this.upgrade.resolveMaxConnections(); }

  private resolveAuthFailRateLimit(): { max: number; windowMs: number } {
    return this.upgrade.resolveAuthFailRateLimit();
  }

  private checkAuthFailRateLimit(peerIp: string): { blocked: false } | { blocked: true; retryAfterSec: number } {
    return this.upgrade.checkAuthFailRateLimit(peerIp);
  }

  private recordAuthFailure(peerIp: string): void { return this.upgrade.recordAuthFailure(peerIp); }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, opts: { rejectUnknownPath?: boolean } = {}): boolean {
    return this.upgrade.handleUpgrade(req, socket, head, opts);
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
    attachSession(this.sessionHost, conn, authOrAllowedNodeId, authStartSeq ?? this.revocationSeq);
  }

  private clearReopenedGraceTimer(turnId: string): void { return this.reopened.clearReopenedGraceTimer(turnId); }

  private armReopenedGraceTimer(rec: TurnLeaseRecord): void { return this.reopened.armReopenedGraceTimer(rec); }

  private expireReopenedGraceLeases(ts: number): TurnLeaseRecord[] {
    return this.reopened.expireReopenedGraceLeases(ts);
  }

  /** Advance both lease ledgers using one clock value. */
  advanceTime(now?: number): TurnLeaseRecord[] {
    const ts = now ?? this.now();
    return [...this.leaseMachine.advanceTime(ts), ...this.expireReopenedGraceLeases(ts)];
  }

  /** Purge all lease records from the previous workspace epoch. */
  resetLeaseState(_reason = 'workspace_epoch_changed'): void {
    for (const turnId of this.reopened.graceTimers.keys()) this.clearReopenedGraceTimer(turnId);
    this.reopened.records.clear();
    this.leaseMachine.reset();
  }

  dispatchTurn(req: DispatchTurnRequest): DispatchTurnResult {
    this.expireReopenedGraceLeases(this.now());
    if (!validateDispatchTurnInput(req)) return { ok: false, reason: 'invalid_input' };
    const reopened = this.reopened.records.get(req.turnId);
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
    this.reopened.records.delete(req.turnId);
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
    const reopened = this.reopened.records.get(turnId);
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
    const reopened = this.reopened.records.get(turnId);
    const base = this.leaseMachine.getLease(turnId);
    if (reopened && (!base || base.leaseEpoch <= reopened.leaseEpoch)) {
      return { ...reopened };
    }
    return base;
  }
  onReopenedLeaseTransition(listener: (event: LeaseTransitionEvent) => void): () => void {
    this.reopened.listeners.add(listener);
    return () => { this.reopened.listeners.delete(listener); };
  }
  listReopenedActiveLeases(nodeId?: string): TurnLeaseRecord[] {
    this.expireReopenedGraceLeases(this.now());
    const out: TurnLeaseRecord[] = [];
    for (const rec of this.reopened.records.values()) {
      if (!isActiveLeaseState(rec.state)) continue;
      if (nodeId !== undefined && rec.nodeId !== nodeId) continue;
      out.push({ ...rec });
    }
    return out;
  }

  private emitReopenedLeaseTransition(ev: LeaseTransitionEvent): void {
    return this.reopened.emitReopenedLeaseTransition(ev);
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

  private trimTerminalReopenedLeases(): void { return this.reopened.trimTerminalReopenedLeases(); }

  private completeTurnWithReopenedFallback(
    turnId: string,
    nodeId: string,
    leaseEpoch: number,
    outcome: 'ok' | 'error' | 'cancelled',
    ts: number,
    meta?: CompleteTurnMeta,
  ): CompleteTurnResult {
    return this.reopened.completeTurnWithReopenedFallback(turnId, nodeId, leaseEpoch, outcome, ts, meta);
  }

  private cancelReopenedTurn(reopened: TurnLeaseRecord, reason: string, ts: number): CancelTurnResult {
    return this.reopened.cancelReopenedTurn(reopened, reason, ts);
  }

  private onReopenedNodeDisconnected(nodeId: string, ts: number): TurnLeaseRecord[] {
    return this.reopened.onReopenedNodeDisconnected(nodeId, ts);
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const t of this.helloTimers) clearTimeout(t);
    this.helloTimers.clear();
    for (const t of this.idleTimers) clearInterval(t);
    this.idleTimers.clear();
    for (const t of this.reopened.graceTimers.values()) clearTimeout(t);
    this.reopened.graceTimers.clear();
    for (const c of [...this.allConns]) {
      if (c instanceof Rfc6455ServerConnection) c.destroy('server_shutdown'); else c.close(1001, 'server_shutdown');
    }
    this.allConns.clear();
    this.upgrade.reset();
    this.closeSchedulerByConn.clear();
    this.activeConns.clear();
    this.activeOwnerConnByNode.clear();
    this.allowedCapabilitiesByNode.clear();
    this.connByOwnerId.clear();
    this.connsByNode.clear();
    this.helloSeqByNode.clear();
    this.revocationEpochByNode.clear();
    this.reopened.records.clear();
    this.reopened.listeners.clear();
    if (this.ownsLeaseMachine) this.leaseMachine.dispose();
    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  }
}

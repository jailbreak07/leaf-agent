import { validateActionScopeText } from '../action-scope.ts';
import { TURN_BUSY_FEATURE, encodeFrame, type TurnAssignFrame } from '../protocol.ts';
import type { TransportConnection } from '../rfc6455.ts';
import { DEFAULT_CLI_AUTH_CACHE_TTL_MS } from '../scan/cli-probe-cache.ts';
import { remoteRuntimeId } from '../setup/drivers.ts';
import type { ActiveLocalTurn } from '../wss-client-protocol.ts';
import { LEGACY_BUSY_RETRY_FLOOR_MS } from './constants.ts';
import type { ClientCapabilities } from './capabilities.ts';
import type { CompletionDelivery } from './completion-delivery.ts';
import type { CompletionRecovery } from './completion-recovery.ts';
import type { ActiveTurnRecord, ClientHost, TurnExecutionOutcome } from './contracts.ts';

export class LocalTurns {
  private readonly host: ClientHost;
  private readonly profile: ClientCapabilities;
  private readonly recovery: CompletionRecovery;
  private readonly delivery: CompletionDelivery;

  constructor(host: ClientHost, profile: ClientCapabilities, recovery: CompletionRecovery, delivery: CompletionDelivery) {
    this.host = host;
    this.profile = profile;
    this.recovery = recovery;
    this.delivery = delivery;
  }

  readonly activeTurns = new Map<string, ActiveTurnRecord>();
  private readonly legacyBusyActors = new Set<string>();

  getPendingDispatchCount(agentType?: string): number {
    if (agentType !== undefined) return this.host.pendingDispatchCountByAgent.get(agentType) ?? 0;
    let total = 0;
    for (const c of this.host.pendingDispatchCountByAgent.values()) total += c;
    return total;
  }
  /** Turns whose local executor is still running. Completion delivery is tracked separately. */
  getActiveTurnCount(): number { return this.activeTurns.size; }
  abortActiveTurns(reason = 'node_shutdown'): string[] {
    const aborted: string[] = [];
    for (const active of this.activeTurns.values()) {
      aborted.push(active.turnId);
      if (!active.abortController.signal.aborted) active.abortController.abort(reason);
    }
    return aborted;
  }
  sendNack(conn: TransportConnection, f: TurnAssignFrame, reason: string): void {
    try {
      conn.send(encodeFrame({ type: 'turn.ack', turnId: f.turnId, leaseEpoch: f.leaseEpoch, accepted: false, reason, ts: Date.now() }));
    } catch {
      this.host.forceReconnect('turn_ack_send_error');
    }
  }

  handleTurnAssign(conn: TransportConnection, frame: TurnAssignFrame): void {
    if (!this.host.handshakeComplete) return this.sendNack(conn, frame, 'handshake_incomplete');
    if (this.profile.draining) return this.sendNack(conn, frame, 'node_draining');
    try { validateActionScopeText(frame.actionScope); } catch { return this.sendNack(conn, frame, 'invalid_action_scope'); }

    const pending = this.recovery.pendingCompletions.get(frame.turnId);
    if (pending && pending.leaseEpoch >= frame.leaseEpoch) return this.sendNack(conn, frame, 'already_completing');
    if (pending) this.recovery.forgetCompletion(frame.turnId);

    const existing = this.activeTurns.get(frame.turnId);
    if (existing) {
      if (existing.leaseEpoch >= frame.leaseEpoch) return this.sendNack(conn, frame, 'already_running');
      existing.abortController.abort('stale_epoch');
      return this.sendNack(conn, frame, 'already_running_draining');
    }

    if (frame.actorId && this.legacyBusyActors.has(frame.actorId) && !this.host.lastHelloAck?.features?.includes(TURN_BUSY_FEATURE)) {
      return this.sendNack(conn, frame, 'no_capacity');
    }
    const effectiveRuntime = this.host.getRuntimes().find((r) => r.agentType === frame.agentType);
    const staticRuntime = this.host.opts.getRuntimes ? undefined : this.profile.runtimes.find((r) => r.agentType === frame.agentType);
    if (!effectiveRuntime || effectiveRuntime.health === 'unavailable' || effectiveRuntime.availableConcurrency < 1) {
      return this.sendNack(conn, frame, 'no_capacity');
    }

    if (staticRuntime) staticRuntime.availableConcurrency -= 1;
    this.host.pendingDispatchCountByAgent.set(frame.agentType, (this.host.pendingDispatchCountByAgent.get(frame.agentType) ?? 0) + 1);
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
      this.host.forceReconnect('turn_ack_send_error');
      return;
    }

    void Promise.resolve()
      .then(() => {
        if (this.host.closed) { this.releasePendingDispatch(active); return { outcome: 'cancelled' as const }; }
        try { return this.host.opts.onTurn(frame, abortController.signal); }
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

  releasePendingDispatch(a: ActiveLocalTurn): void {
    if (a.pendingReleased) return;
    a.pendingReleased = true;
    const prev = this.host.pendingDispatchCountByAgent.get(a.agentType) ?? 0;
    if (prev <= 1) this.host.pendingDispatchCountByAgent.delete(a.agentType);
    else this.host.pendingDispatchCountByAgent.set(a.agentType, prev - 1);
  }

  releaseSlot(a: ActiveLocalTurn): void {
    this.releasePendingDispatch(a);
    if (a.slotReleased) return;
    a.slotReleased = true;
    if (!this.host.opts.getRuntimes) {
      const rt = this.profile.runtimes.find((r) => r.agentType === a.agentType);
      if (rt && rt.availableConcurrency < rt.maxConcurrency) rt.availableConcurrency += 1;
    }
  }

  finishLocalTurn(assign: TurnAssignFrame, active: ActiveTurnRecord, res: TurnExecutionOutcome): void {
    if (this.activeTurns.get(active.turnId) === active) this.activeTurns.delete(active.turnId);
    if (active.grace) {
      clearTimeout(active.grace.timer);
      active.grace = undefined;
    }
    this.releaseSlot(active);
    if (this.host.closed || active.staleCancelled) return;
    const rawRuntime =
      res.runtimeId?.trim() ||
      (assign.agentType !== 'default' ? assign.agentType : '');
    const resolvedRuntimeId = rawRuntime ? remoteRuntimeId(rawRuntime) : '';
    const isAuthRequired =
      res.outcome === 'error' &&
      (res.telemetry?.exitAttribution === 'AUTH_REQUIRED' || /^AUTH_REQUIRED(?::|$)/i.test(res.error?.trim() ?? ''));
    if (isAuthRequired && resolvedRuntimeId) {
      this.profile.authQuarantinedRuntimes.set(resolvedRuntimeId, this.host.now() + DEFAULT_CLI_AUTH_CACHE_TTL_MS);
      void this.host.markDegraded(
        `AUTH_REQUIRED:${resolvedRuntimeId}`,
        [`cli:${resolvedRuntimeId}`, `cli-auth:${resolvedRuntimeId}`],
        { immediate: true },
      ).catch(() => false);
    } else if (res.outcome === 'ok' && resolvedRuntimeId && this.profile.authQuarantinedRuntimes.has(resolvedRuntimeId)) {
      this.host.clearDegraded([`cli:${resolvedRuntimeId}`, `cli-auth:${resolvedRuntimeId}`]);
      void this.host.flushHeartbeat({ includeManifest: true, immediate: true }).catch(() => false);
    }
    const complete = this.delivery.buildCompletionFrame(assign, res);
    // Throttle re-admission, never the first NACK: reconnect can fence a
    // released kernel claim before a delayed completion reaches the gateway.
    const actorId = assign.actorId;
    if (actorId && res.outcome === 'busy' && !this.host.lastHelloAck?.features?.includes(TURN_BUSY_FEATURE)) {
      this.legacyBusyActors.add(actorId);
      setTimeout(() => this.legacyBusyActors.delete(actorId), LEGACY_BUSY_RETRY_FLOOR_MS).unref();
    }
    this.delivery.enqueue(assign, complete);
  }

  expireWorktreeTurns(now: number): void {
    for (const active of this.activeTurns.values()) {
      if (active.grace && now >= active.grace.expiresAt) this.expireWorktreeTurn(active);
    }
  }

  resolveWorktreeDisconnectGraceMs(): number | undefined {
    const override = this.host.opts.worktreeDisconnectGraceMs;
    if (override !== undefined) {
      return Number.isFinite(override) && override > 0 ? Math.max(1, Math.floor(override)) : undefined;
    }
    const ms = this.host.lastHelloAck?.graceDisconnectMs;
    return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.floor(ms)) : undefined;
  }

  expireWorktreeTurn(active: ActiveTurnRecord): void {
    if (this.activeTurns.get(active.turnId) !== active) return;
    this.cancelLocalTurn(active.turnId, active.leaseEpoch, 'transport_disconnected', true);
    // An in-flight hello may already have advertised this now-expired lease.
    if (this.host.conn && !this.host.handshakeComplete) this.host.forceReconnect('worktree_turn_grace_expired');
  }

  suspendWorktreeTurns(): void {
    const ms = this.resolveWorktreeDisconnectGraceMs();
    if (!ms) return;
    for (const active of this.activeTurns.values()) {
      if (!active.worktreeLeaseId || active.grace || active.abortController.signal.aborted) continue;
      const timer = setTimeout(() => this.expireWorktreeTurn(active), ms);
      timer.unref?.();
      active.grace = { timer, expiresAt: this.host.now() + ms };
    }
  }

  cancelLocalTurn(turnId: string, leaseEpoch: number, reason: string, markStale = false): void {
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

  close(reason: string): void {
    for (const a of this.activeTurns.values()) {
      if (a.grace) { clearTimeout(a.grace.timer); a.grace = undefined; }
      a.abortController.abort(reason);
      this.releaseSlot(a);
    }
    this.activeTurns.clear();
    this.host.pendingDispatchCountByAgent.clear();
  }
}

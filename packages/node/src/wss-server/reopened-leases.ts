import {
  type LeaseStateMachine,
  isActiveLeaseState,
  type CancelTurnResult,
  type CompleteTurnMeta,
  type CompleteTurnResult,
  type LeaseTransitionEvent,
  type TurnLeaseRecord,
} from '../lease-state.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Completing leases restored by reconciliation after the original ledger lost ownership. */
export class ReopenedLeases {
  readonly records = new Map<string, TurnLeaseRecord>();
  readonly graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly listeners = new Set<(event: LeaseTransitionEvent) => void>();

  private readonly now: () => number;
  private readonly leaseMachine: LeaseStateMachine;

  constructor(now: () => number, leaseMachine: LeaseStateMachine) {
    this.now = now;
    this.leaseMachine = leaseMachine;
  }

  clearReopenedGraceTimer(turnId: string): void {
    const timer = this.graceTimers.get(turnId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.graceTimers.delete(turnId);
    }
  }

  armReopenedGraceTimer(rec: TurnLeaseRecord): void {
    this.clearReopenedGraceTimer(rec.turnId);
    if (rec.state !== 'grace_disconnected' || rec.graceExpiresAt === null) return;
    const leaseEpoch = rec.leaseEpoch;
    const delayMs = Math.max(1, rec.graceExpiresAt - this.now());
    const timer = setTimeout(() => {
      this.graceTimers.delete(rec.turnId);
      const current = this.records.get(rec.turnId);
      if (!current || current.leaseEpoch !== leaseEpoch || current.state !== 'grace_disconnected') return;
      const expiresAt = current.graceExpiresAt ?? this.now();
      this.expireReopenedGraceLeases(Math.max(this.now(), expiresAt));
    }, delayMs);
    timer.unref?.();
    this.graceTimers.set(rec.turnId, timer);
  }

  expireReopenedGraceLeases(ts: number): TurnLeaseRecord[] {
    const out: TurnLeaseRecord[] = [];
    for (const [turnId, rec] of this.records.entries()) {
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
      this.records.delete(turnId);
      out.push(snapshot);
    }
    return out;
  }

  emitReopenedLeaseTransition(ev: LeaseTransitionEvent): void {
    for (const fn of this.listeners) fn(ev);
  }

  trimTerminalReopenedLeases(): void {
    const maxTerminal = 10_000;
    if (this.records.size <= maxTerminal) return;
    for (const [turnId, rec] of this.records.entries()) {
      if (this.records.size <= maxTerminal) break;
      if (!isActiveLeaseState(rec.state)) this.records.delete(turnId);
    }
  }

  completeTurnWithReopenedFallback(
    turnId: string,
    nodeId: string,
    leaseEpoch: number,
    outcome: 'ok' | 'error' | 'cancelled',
    ts: number,
    meta?: CompleteTurnMeta,
  ): CompleteTurnResult {
    this.expireReopenedGraceLeases(ts);
    const reopened = this.records.get(turnId);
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

  cancelReopenedTurn(reopened: TurnLeaseRecord, reason: string, ts: number): CancelTurnResult {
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

  onReopenedNodeDisconnected(nodeId: string, ts: number): TurnLeaseRecord[] {
    this.expireReopenedGraceLeases(ts);
    const out: TurnLeaseRecord[] = [];
    for (const rec of this.records.values()) {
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
}

// Monotonic lease & connection-decoupled state machine (Route A Milestone A1).

import type { ActiveLeaseToken, LeaseReconcileDirective } from './protocol.ts';

export const DEFAULT_GRACE_DISCONNECT_MS = 90_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export type TurnLeaseState = 'connected' | 'grace_disconnected' | 'waiting_node' | 'completed' | 'cancelled';

type LeaseInputs = Readonly<{ blobRefs?: readonly string[]; inputManifestSha256?: string }>;

export interface TurnLeaseRecord {
  inputs?: LeaseInputs;
  turnId: string; nodeId: string; leaseEpoch: number; state: TurnLeaseState;
  createdAt: number; updatedAt: number; disconnectedAt: number | null;
  graceExpiresAt: number | null; completedAt: number | null;
  outcome?: 'ok' | 'error' | 'cancelled'; cancelReason?: string;
  outputSha256?: string; sessionId?: string; error?: string;
  completing?: boolean;
}
export interface LeaseTransitionEvent {
  turnId: string; nodeId: string; leaseEpoch: number;
  from: TurnLeaseState | null; to: TurnLeaseState; reason: string; ts: number;
  outputSha256?: string; sessionId?: string; error?: string;
}
export interface CompleteTurnMeta {
  outputSha256?: string;
  sessionId?: string;
  error?: string;
}
export type AssignTurnResult =
  | { ok: true; lease: TurnLeaseRecord }
  | { ok: false; reason: 'already_active' | 'already_completed' | 'invalid_input'; lease?: TurnLeaseRecord };
export type CompleteTurnResult =
  | { accepted: true; lease: TurnLeaseRecord }
  | { accepted: false; reason: 'unknown_turn' | 'node_mismatch' | 'stale_epoch' | 'already_terminal'; lease?: TurnLeaseRecord };
export type CancelTurnResult =
  | { cancelled: true; lease: TurnLeaseRecord }
  | { cancelled: false; reason: 'unknown_turn' | 'node_mismatch' | 'stale_epoch' | 'already_terminal'; lease?: TurnLeaseRecord };
export interface HandshakeReconcileResult {
  directives: LeaseReconcileDirective[]; continuedTurnIds: string[]; staleTurnIds: string[]; missingTurnIds: string[];
}
export interface LeaseStateMachineOptions {
  graceDisconnectMs?: number; maxTerminalLeases?: number; now?: () => number; disableRealTimers?: boolean;
}

export const isActiveLeaseState = (s: TurnLeaseState): boolean =>
  s === 'connected' || s === 'grace_disconnected' || s === 'waiting_node';

export class LeaseStateMachine {
  readonly graceDisconnectMs: number;
  private readonly maxTerminalLeases: number; private readonly nowFn: () => number;
  private readonly disableRealTimers: boolean;
  private readonly leases = new Map<string, TurnLeaseRecord>();
  private readonly highestEpoch = new Map<string, number>();
  private readonly terminalOrder = new Set<string>();
  private readonly graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<(event: LeaseTransitionEvent) => void>();

  constructor(opts: LeaseStateMachineOptions = {}) {
    const graceMs = opts.graceDisconnectMs ?? DEFAULT_GRACE_DISCONNECT_MS;
    if (!Number.isFinite(graceMs) || graceMs < 1) throw new Error('graceDisconnectMs must be positive');
    const maxTerm = opts.maxTerminalLeases ?? 10_000;
    if (!Number.isInteger(maxTerm) || maxTerm < 1) throw new Error('maxTerminalLeases must be positive int');
    this.graceDisconnectMs = Math.floor(graceMs); this.maxTerminalLeases = maxTerm;
    this.nowFn = opts.now ?? (() => Date.now()); this.disableRealTimers = opts.disableRealTimers === true;
  }

  onTransition(listener: (event: LeaseTransitionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private emit(ev: LeaseTransitionEvent): void { for (const fn of this.listeners) fn(ev); }

  private clearTimer(turnId: string): void {
    const t = this.graceTimers.get(turnId);
    if (t !== undefined) { clearTimeout(t); this.graceTimers.delete(turnId); }
  }

  private armGraceTimer(turnId: string, leaseEpoch: number): void {
    this.clearTimer(turnId);
    if (this.disableRealTimers) return;
    const t = setTimeout(() => {
      this.graceTimers.delete(turnId);
      const cur = this.leases.get(turnId);
      if (cur && cur.leaseEpoch === leaseEpoch && cur.state === 'grace_disconnected') this.toWaiting(cur, this.nowFn(), 'grace_expired');
    }, Math.max(1, this.graceDisconnectMs));
    t.unref?.();
    this.graceTimers.set(turnId, t);
  }

  private toWaiting(rec: TurnLeaseRecord, ts: number, reason: string): void {
    if (rec.state !== 'grace_disconnected' && rec.state !== 'connected') return;
    const from = rec.state;
    this.clearTimer(rec.turnId);
    rec.state = 'waiting_node'; rec.updatedAt = ts;
    this.emit({ turnId: rec.turnId, nodeId: rec.nodeId, leaseEpoch: rec.leaseEpoch, from, to: 'waiting_node', reason, ts });
  }

  private finalizeLease(
    rec: TurnLeaseRecord, nextState: 'completed' | 'cancelled',
    outcome: 'ok' | 'error' | 'cancelled', reason: string, ts: number, cancelReason?: string,
    meta?: CompleteTurnMeta,
  ): TurnLeaseRecord {
    const from = rec.state;
    this.clearTimer(rec.turnId);
    delete rec.inputs;
    rec.state = nextState; rec.updatedAt = ts; rec.completedAt = ts;
    rec.disconnectedAt = null; rec.graceExpiresAt = null; rec.outcome = outcome;
    if (cancelReason !== undefined) rec.cancelReason = cancelReason;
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
    if (validOutputSha !== undefined) rec.outputSha256 = validOutputSha;
    if (validSessionId !== undefined) rec.sessionId = validSessionId;
    if (validError !== undefined) rec.error = validError;
    this.terminalOrder.delete(rec.turnId);
    this.terminalOrder.add(rec.turnId);
    while (this.terminalOrder.size > this.maxTerminalLeases) {
      const oldest = this.terminalOrder.values().next().value;
      if (oldest === undefined) break;
      this.terminalOrder.delete(oldest); this.leases.delete(oldest); this.highestEpoch.delete(oldest);
    }
    this.emit({
      turnId: rec.turnId, nodeId: rec.nodeId, leaseEpoch: rec.leaseEpoch, from, to: nextState, reason, ts,
      ...(validOutputSha !== undefined ? { outputSha256: validOutputSha } : {}),
      ...(validSessionId !== undefined ? { sessionId: validSessionId } : {}),
      ...(validError !== undefined ? { error: validError } : {}),
    });
    return { ...rec };
  }

  assignTurn(turnId: string, nodeId: string, now?: number, explicitLeaseEpoch?: number, inputs?: LeaseInputs): AssignTurnResult {
    if (!turnId?.trim() || !nodeId?.trim()) return { ok: false, reason: 'invalid_input' };
    if (
      explicitLeaseEpoch !== undefined &&
      (typeof explicitLeaseEpoch !== 'number' || !Number.isInteger(explicitLeaseEpoch) || explicitLeaseEpoch < 1)
    ) {
      return { ok: false, reason: 'invalid_input' };
    }
    const existing = this.leases.get(turnId);
    if (existing) {
      if (isActiveLeaseState(existing.state)) return { ok: false, reason: 'already_active', lease: { ...existing } };
      if (existing.state === 'completed') return { ok: false, reason: 'already_completed', lease: { ...existing } };
    }
    const ts = now ?? this.nowFn();
    const minNextEpoch = (this.highestEpoch.get(turnId) ?? 0) + 1;
    const nextEpoch = explicitLeaseEpoch !== undefined ? Math.max(minNextEpoch, explicitLeaseEpoch) : minNextEpoch;
    this.highestEpoch.set(turnId, nextEpoch);
    this.terminalOrder.delete(turnId);
    const rec: TurnLeaseRecord = {
      turnId, nodeId, leaseEpoch: nextEpoch, state: 'connected',
      createdAt: ts, updatedAt: ts, disconnectedAt: null, graceExpiresAt: null, completedAt: null,
    };
    if (inputs?.blobRefs?.length || inputs?.inputManifestSha256) {
      rec.inputs = Object.freeze({
        blobRefs: Object.freeze([...(inputs.blobRefs ?? [])]),
        inputManifestSha256: inputs.inputManifestSha256,
      });
    }
    this.leases.set(turnId, rec);
    this.emit({ turnId, nodeId, leaseEpoch: nextEpoch, from: existing ? existing.state : null, to: 'connected', reason: 'assigned', ts });
    return { ok: true, lease: { ...rec } };
  }

  onNodeDisconnected(nodeId: string, now?: number): TurnLeaseRecord[] {
    const ts = now ?? this.nowFn();
    const out: TurnLeaseRecord[] = [];
    for (const rec of this.leases.values()) {
      if (rec.nodeId !== nodeId || rec.state !== 'connected') continue;
      rec.state = 'grace_disconnected'; rec.updatedAt = ts; rec.disconnectedAt = ts;
      rec.graceExpiresAt = ts + this.graceDisconnectMs;
      this.armGraceTimer(rec.turnId, rec.leaseEpoch);
      this.emit({ turnId: rec.turnId, nodeId, leaseEpoch: rec.leaseEpoch, from: 'connected', to: 'grace_disconnected', reason: 'transport_disconnected', ts });
      out.push({ ...rec });
    }
    return out;
  }

  onNodeProlongedOffline(nodeId: string, now?: number): TurnLeaseRecord[] {
    const ts = now ?? this.nowFn();
    const out: TurnLeaseRecord[] = [];
    for (const rec of this.leases.values()) {
      if (rec.nodeId !== nodeId || (rec.state !== 'connected' && rec.state !== 'grace_disconnected')) continue;
      if (rec.disconnectedAt === null) rec.disconnectedAt = ts;
      this.toWaiting(rec, ts, 'prolonged_offline');
      out.push({ ...rec });
    }
    return out;
  }

  advanceTime(now?: number): TurnLeaseRecord[] {
    const ts = now ?? this.nowFn();
    const out: TurnLeaseRecord[] = [];
    for (const rec of this.leases.values()) {
      if (rec.state === 'grace_disconnected' && rec.graceExpiresAt !== null && ts >= rec.graceExpiresAt) {
        this.toWaiting(rec, ts, 'grace_expired');
        out.push({ ...rec });
      }
    }
    return out;
  }

  reconcileNodeHandshake(nodeId: string, activeLeases: readonly ActiveLeaseToken[], now?: number): HandshakeReconcileResult {
    const ts = now ?? this.nowFn();
    const directives: LeaseReconcileDirective[] = [];
    const continuedTurnIds: string[] = [];
    const staleTurnIds: string[] = [];
    const reported = new Set<string>();

    for (const tok of activeLeases) {
      const rec = this.leases.get(tok.turnId);
      const staleReason = !rec ? 'unknown_turn'
        : rec.nodeId !== nodeId ? 'node_mismatch'
        : rec.leaseEpoch !== tok.leaseEpoch ? 'stale_epoch'
        : !isActiveLeaseState(rec.state) ? `already_${rec.state}`
        : null;
      if (staleReason !== null) {
        directives.push({ turnId: tok.turnId, leaseEpoch: tok.leaseEpoch, action: 'cancel_stale', reason: staleReason });
        staleTurnIds.push(tok.turnId);
        continue;
      }
      // A rejected token does not prove that the replacement socket owns
      // the current assignment, even if the turn ID was reused.
      reported.add(tok.turnId);
      const prev = rec!.state;
      this.clearTimer(rec!.turnId);
      rec!.state = 'connected'; rec!.updatedAt = ts; rec!.disconnectedAt = null; rec!.graceExpiresAt = null;
      if (tok.state === 'completing') rec!.completing = true;
      // A new socket can supersede the old one before its close is observed.
      // The matching hello still confirms receipt of this assignment.
      this.emit({ turnId: rec!.turnId, nodeId, leaseEpoch: rec!.leaseEpoch, from: prev, to: 'connected', reason: 'reconciled_reconnect', ts });
      directives.push({ turnId: tok.turnId, leaseEpoch: tok.leaseEpoch, action: 'continue' });
      continuedTurnIds.push(tok.turnId);
    }

    const missingTurnIds: string[] = [];
    for (const rec of this.leases.values()) {
      if (rec.nodeId === nodeId && isActiveLeaseState(rec.state) && !reported.has(rec.turnId)) missingTurnIds.push(rec.turnId);
    }
    return { directives, continuedTurnIds, staleTurnIds, missingTurnIds };
  }

  adoptActiveLease(
    turnId: string,
    nodeId: string,
    leaseEpoch: number,
    now?: number,
    opts?: { completing?: boolean },
  ): TurnLeaseRecord | null {
    if (!turnId?.trim() || !nodeId?.trim() || !Number.isInteger(leaseEpoch) || leaseEpoch < 1) return null;
    const existing = this.leases.get(turnId);
    if (existing) return null;
    const ts = now ?? this.nowFn();
    this.highestEpoch.set(turnId, Math.max(this.highestEpoch.get(turnId) ?? 0, leaseEpoch));
    this.terminalOrder.delete(turnId);
    const rec: TurnLeaseRecord = {
      turnId, nodeId, leaseEpoch, state: 'connected',
      createdAt: ts, updatedAt: ts, disconnectedAt: null, graceExpiresAt: null, completedAt: null,
      ...(opts?.completing === true ? { completing: true } : {}),
    };
    this.leases.set(turnId, rec);
    this.emit({ turnId, nodeId, leaseEpoch, from: null, to: 'connected', reason: 'adopted_on_reconnect', ts });
    return { ...rec };
  }

  markCompleting(turnId: string, nodeId: string, leaseEpoch: number): boolean {
    const rec = this.leases.get(turnId);
    if (!rec || rec.nodeId !== nodeId || rec.leaseEpoch !== leaseEpoch || !isActiveLeaseState(rec.state)) {
      return false;
    }
    rec.completing = true;
    return true;
  }

  completeTurn(
    turnId: string,
    nodeId: string,
    leaseEpoch: number,
    outcome: 'ok' | 'error' | 'cancelled',
    now?: number,
    meta?: CompleteTurnMeta,
  ): CompleteTurnResult {
    const rec = this.leases.get(turnId);
    if (!rec) return { accepted: false, reason: 'unknown_turn' };
    if (rec.nodeId !== nodeId) return { accepted: false, reason: 'node_mismatch', lease: { ...rec } };
    if (rec.leaseEpoch !== leaseEpoch) return { accepted: false, reason: 'stale_epoch', lease: { ...rec } };
    if (!isActiveLeaseState(rec.state)) return { accepted: false, reason: 'already_terminal', lease: { ...rec } };
    return {
      accepted: true,
      lease: this.finalizeLease(
        rec,
        outcome === 'cancelled' ? 'cancelled' : 'completed',
        outcome,
        `turn_complete_${outcome}`,
        now ?? this.nowFn(),
        undefined,
        meta,
      ),
    };
  }

  cancelTurn(turnId: string, reason: string, expectedEpoch?: number, now?: number, expectedNodeId?: string): CancelTurnResult {
    const rec = this.leases.get(turnId);
    if (!rec) return { cancelled: false, reason: 'unknown_turn' };
    if (expectedNodeId !== undefined && rec.nodeId !== expectedNodeId) return { cancelled: false, reason: 'node_mismatch', lease: { ...rec } };
    if (expectedEpoch !== undefined && rec.leaseEpoch !== expectedEpoch) return { cancelled: false, reason: 'stale_epoch', lease: { ...rec } };
    if (!isActiveLeaseState(rec.state)) return { cancelled: false, reason: 'already_terminal', lease: { ...rec } };
    return { cancelled: true, lease: this.finalizeLease(rec, 'cancelled', 'cancelled', reason, now ?? this.nowFn(), reason) };
  }

  getLease(turnId: string): TurnLeaseRecord | null { const r = this.leases.get(turnId); return r ? { ...r } : null; }
  listLeases(nodeId?: string): TurnLeaseRecord[] {
    return [...this.leases.values()].filter((r) => nodeId === undefined || r.nodeId === nodeId).map((r) => ({ ...r }));
  }
  listActiveLeases(nodeId?: string): TurnLeaseRecord[] { return this.listLeases(nodeId).filter((r) => isActiveLeaseState(r.state)); }
  /** Drop all in-memory lease records while retaining epoch fences for reused turn IDs. */
  reset(): void {
    for (const t of this.graceTimers.values()) clearTimeout(t);
    this.graceTimers.clear();
    this.leases.clear();
    this.terminalOrder.clear();
  }
  dispose(): void { for (const t of this.graceTimers.values()) clearTimeout(t); this.graceTimers.clear(); }
}

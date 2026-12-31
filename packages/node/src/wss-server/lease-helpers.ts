import { isActiveLeaseState, type LeaseStateMachine, type LeaseTransitionEvent, type TurnLeaseRecord } from '../lease-state.ts';
import { Rfc6455ServerConnection, type TransportConnection } from '../rfc6455.ts';
import type { LeaseReconcileDirective, NodeHelloFrame, NodePlacement, RuntimeCapability } from '../protocol.ts';
import type { ConnectionAuthScope, RegisteredNodeState } from './contracts.ts';


const cloneRuntime = (r: RuntimeCapability): RuntimeCapability => ({
  ...r,
  ...(r.models !== undefined ? { models: [...r.models] } : {}),
  ...(r.sandboxModes !== undefined ? { sandboxModes: [...r.sandboxModes] } : {}),
});

export function mergeReconcileDirectives(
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

export function buildRegisteredNodeState(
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
    ...(authScope.deviceLabel?.trim() ? { label: authScope.deviceLabel.trim() } : {}),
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

export function resolveHelloAbortReason(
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

export function applyReconciledHandshakeLeases(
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

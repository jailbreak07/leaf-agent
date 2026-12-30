import crypto from 'node:crypto';
import { isActiveLeaseState } from '../lease-state.ts';
import { sanitizePlatformCapabilities } from '../platform-tags.ts';
import {
  GIT_SYNC_FEATURE,
  PROTOCOL_VERSION,
  ProtocolValidationError,
  decodeFrame,
  encodeFrame,
  type LeaseReconcileDirective,
  type NodeHeartbeatFrame,
  type NodeHelloFrame,
  type NodePlacement,
  type NodeProtocolFrame,
} from '../protocol.ts';
import type { TransportConnection } from '../rfc6455.ts';
import { cloneNode, type ConnectionAuthScope } from './contracts.ts';
import { applyHeartbeatToLiveNode, buildCandidateHeartbeatNode } from './heartbeat-helpers.ts';
import {
  applyReconciledHandshakeLeases,
  buildRegisteredNodeState,
  mergeReconcileDirectives,
  resolveHelloAbortReason,
} from './lease-helpers.ts';
import { sendErr, trimAllowedCapabilities } from './protocol-helpers.ts';
import type { SessionHost, SessionState } from './session-state.ts';

interface FrameContext {
  conn: TransportConnection;
  authScope: ConnectionAuthScope;
  allowedNodeId?: string;
  connStartSeq: number;
  ownerConnId: string;
  heartbeatMs: number;
  stopWsPing: () => void;
  clearHelloTimer: () => void;
  clearIdleTimer: () => void;
}

/** Keep hello and heartbeat checks on the same live binding across asynchronous hooks. */
export function createFrameProcessor(host: SessionHost, state: SessionState, context: FrameContext) {
  const {
    conn, authScope, allowedNodeId, connStartSeq, ownerConnId, heartbeatMs,
    stopWsPing, clearHelloTimer, clearIdleTimer,
  } = context;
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
    const willFinalizeDisconnect = state.boundNodeId !== null && host.activeConns.get(state.boundNodeId) === conn;
    if (closeCode !== undefined && conn.isOpen()) {
      if (errCode && errMsg) sendErr(conn, errCode, errMsg, Date.now());
      conn.close(closeCode, closeReason ?? abortReason);
    }
    if (notifyAborted && !willFinalizeDisconnect) {
      host.invokeOnHelloAborted(nodeId, ownerConnId, abortReason);
    }
  };

  return async (raw: string): Promise<void> => {
    if (!conn.isOpen()) return;
    if (state.boundNodeId !== null && host.activeConns.get(state.boundNodeId) !== conn) return;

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
      host.reportInternalError('decodeFrame', err);
      return sendErr(conn, 'INVALID_FRAME', 'Invalid protocol frame');
    }
    const now = Date.now();
    if (frame.type === 'node.hello') {
      if (allowedNodeId !== undefined && frame.nodeId !== allowedNodeId) {
        clearHelloTimer(); clearIdleTimer();
        sendErr(conn, 'NODE_ID_MISMATCH', 'Token does not match nodeId', now);
        return conn.close(1008, 'node_id_mismatch');
      }
      if (state.boundNodeId !== null && frame.nodeId !== state.boundNodeId) {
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
      host.trackNodeConn(nodeId, conn);
      state.trackedHelloNodeId = nodeId;
      const isRevokedInFlight = (): boolean => host.closed || (host.revocationEpochByNode.get(nodeId) ?? 0) > connStartSeq;
      if (isRevokedInFlight()) {
        clearHelloTimer(); clearIdleTimer();
        if (conn.isOpen()) conn.close(1008, 'credential_revoked');
        return;
      }
      // A displaced client's retries must not change helloSeq or reach kernel
      // lease reconciliation while the replacement is still serving work.
      const owner = host.activeConns.get(nodeId);
      if (frame.onlyIfVacant && owner && owner !== conn && owner.isOpen()) {
        return abortInFlightHello(nodeId, false, 'superseded_by_reconnect', 1012, 'superseded_by_reconnect');
      }
      const sessionId = crypto.randomUUID();
      const nodeState = buildRegisteredNodeState(
        frame, ownerConnId, effectivePlacement, effectiveCapabilities, authScope, sessionId, now,
      );

      state.helloReceived = true;
      const helloSeq = (host.helloSeqByNode.get(nodeId) ?? 0) + 1;
      host.helloSeqByNode.delete(nodeId);
      host.helloSeqByNode.set(nodeId, helloSeq);
      host.pruneHelloSeqEntries();
      if (host.opts.verifyNodeActive) {
        let activeOk = false;
        try {
          activeOk = await host.opts.verifyNodeActive(nodeId, authScope);
        } catch (err) {
          host.reportInternalError(`verifyNodeActive:${nodeId}`, err);
          abortInFlightHello(nodeId, false, state.observedCloseReason ?? 'handshake_failed', 1011, 'handshake_failed', 'HANDSHAKE_FAILED', 'Handshake failed');
          return;
        }
        if (!activeOk || isRevokedInFlight() || !conn.isOpen()) {
          const abortReason = !activeOk
            ? (state.observedCloseReason ?? 'credential_revoked')
            : resolveHelloAbortReason(conn, isRevokedInFlight(), state.observedCloseReason);
          abortInFlightHello(nodeId, false, abortReason, 1008, 'credential_revoked');
          return;
        }
        if (host.helloSeqByNode.get(nodeId) !== helloSeq || (state.boundNodeId !== null && host.activeConns.get(state.boundNodeId) !== conn)) {
          abortInFlightHello(nodeId, false, state.observedCloseReason ?? 'superseded_by_reconnect', 1012, 'superseded_by_reconnect');
          return;
        }
      }
      let extraDirectives: LeaseReconcileDirective[] | void = undefined;
      let beforeHelloInvoked = false;
      if (host.opts.onBeforeHelloAck) {
        beforeHelloInvoked = true;
        try {
          extraDirectives = await host.opts.onBeforeHelloAck(cloneNode(nodeState), effectiveFrame, ownerConnId);
        } catch (err) {
          host.reportInternalError(`onBeforeHelloAck:${nodeId}`, err);
          abortInFlightHello(nodeId, true, state.observedCloseReason ?? 'handshake_failed', 1011, 'handshake_failed', 'HANDSHAKE_FAILED', 'Handshake failed');
          return;
        }
      }
      if (!conn.isOpen() || isRevokedInFlight()) {
        abortInFlightHello(nodeId, beforeHelloInvoked, resolveHelloAbortReason(conn, isRevokedInFlight(), state.observedCloseReason), 1008, 'credential_revoked');
        return;
      }
      if (host.helloSeqByNode.get(nodeId) !== helloSeq) {
        abortInFlightHello(nodeId, beforeHelloInvoked, state.observedCloseReason ?? 'superseded_by_reconnect', 1012, 'superseded_by_reconnect');
        return;
      }
      if (beforeHelloInvoked && host.opts.verifyNodeActive) {
        let activeOk = false;
        try {
          activeOk = await host.opts.verifyNodeActive(nodeId, authScope);
        } catch (err) {
          host.reportInternalError(`verifyNodeActive:${nodeId}`, err);
          abortInFlightHello(nodeId, true, state.observedCloseReason ?? 'handshake_failed', 1011, 'handshake_failed', 'HANDSHAKE_FAILED', 'Handshake failed');
          return;
        }
        if (!activeOk || isRevokedInFlight() || !conn.isOpen()) {
          const abortReason = !activeOk
            ? (state.observedCloseReason ?? 'credential_revoked')
            : resolveHelloAbortReason(conn, isRevokedInFlight(), state.observedCloseReason);
          abortInFlightHello(nodeId, true, abortReason, 1008, 'credential_revoked');
          return;
        }
      }
      if (host.helloSeqByNode.get(nodeId) !== helloSeq || (state.boundNodeId !== null && host.activeConns.get(state.boundNodeId) !== conn)) {
        abortInFlightHello(nodeId, beforeHelloInvoked, state.observedCloseReason ?? 'superseded_by_reconnect', 1012, 'superseded_by_reconnect');
        return;
      }

      clearHelloTimer();
      state.lastActivityAt = host.now();
      let commitNow = Date.now();
      nodeState.connectedAt = commitNow;
      nodeState.lastSeenAt = commitNow;
      state.boundNodeId = nodeId;
      host.connections.resume(nodeId, state.lastActivityAt);
      const prev = host.activeConns.get(state.boundNodeId);
      host.activeConns.set(state.boundNodeId, conn);
      host.activeOwnerConnByNode.set(state.boundNodeId, ownerConnId);
      if (authScope.allowedCapabilities !== undefined) {
        host.allowedCapabilitiesByNode.set(state.boundNodeId, [...authScope.allowedCapabilities]);
      } else {
        host.allowedCapabilitiesByNode.delete(state.boundNodeId);
      }
      if (prev && prev !== conn) {
        prev.close(1012, 'superseded_by_reconnect');
      }
      host.nodes.delete(state.boundNodeId);
      host.nodes.set(state.boundNodeId, nodeState);
      host.pruneDisconnectedNodes();

      let committedDirectives: LeaseReconcileDirective[] | void = undefined;
      if (host.opts.onHelloCommitted) {
        try {
          committedDirectives = await host.opts.onHelloCommitted(cloneNode(nodeState), effectiveFrame, ownerConnId);
        } catch (err) {
          host.reportInternalError(`onHelloCommitted:${nodeId}`, err);
          if (conn.isOpen()) {
            sendErr(conn, 'HANDSHAKE_FAILED', 'Handshake failed', Date.now());
            conn.close(1011, 'handshake_failed');
          }
          host.closeSchedulerByConn.get(conn)?.('handshake_failed');
          return;
        }
        if (!conn.isOpen() || isRevokedInFlight() || host.activeConns.get(state.boundNodeId) !== conn) {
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
      host.reopened.expireReopenedGraceLeases(host.now());
      const combinedExtraDirectives =
        extraDirectives && committedDirectives
          ? mergeReconcileDirectives(extraDirectives, committedDirectives, handshakeCompletingTurns)
          : (committedDirectives ?? extraDirectives);
      const { mergedDirectives, missingTurnIds } = applyReconciledHandshakeLeases(
        host.leaseMachine,
        host.reopened.records,
        (ev) => host.reopened.emitReopenedLeaseTransition(ev),
        () => host.reopened.trimTerminalReopenedLeases(),
        state.boundNodeId,
        frame.activeLeases,
        combinedExtraDirectives,
        commitNow,
      );

      conn.send(encodeFrame({
        type: 'control.hello_ack', protocolVersion: PROTOCOL_VERSION, nodeId: state.boundNodeId, sessionId,
        heartbeatIntervalMs: heartbeatMs,
        graceDisconnectMs: host.leaseMachine.graceDisconnectMs,
        reconciledLeases: mergedDirectives,
        ...(host.opts.features !== undefined ? { features: [...host.opts.features] } : {}),
        ...(host.opts.appVersion !== undefined ? { appVersion: host.opts.appVersion } : {}),
        ts: commitNow,
      }));
      host.helloAckedConns.add(conn);
      if (missingTurnIds.length > 0) host.opts.onMissingTurns?.(state.boundNodeId, [...missingTurnIds]);
      host.opts.onNodeRegistered?.(cloneNode(nodeState), effectiveFrame);
      return;
    }

    if (!state.boundNodeId) return sendErr(conn, 'UNAUTHENTICATED', 'First frame must be node.hello', now);
    if (host.activeConns.get(state.boundNodeId) !== conn) return;

    if (frame.type === 'node.heartbeat') {
      if (frame.nodeId !== state.boundNodeId) return sendErr(conn, 'NODE_ID_MISMATCH', 'Heartbeat nodeId mismatch', now);
      const node = host.nodes.get(state.boundNodeId);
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
      if (host.opts.onBeforeHeartbeatAck) {
        try {
          await host.opts.onBeforeHeartbeatAck(cloneNode(candidateNode), effectiveFrame);
        } catch (err) {
          host.reportInternalError(`onBeforeHeartbeatAck:${state.boundNodeId}`, err);
          if (conn.isOpen() && host.activeConns.get(state.boundNodeId) === conn) {
            sendErr(conn, 'HEARTBEAT_FAILED', 'Heartbeat failed', Date.now());
          }
          return;
        }
      }
      if (!conn.isOpen() || host.activeConns.get(state.boundNodeId) !== conn) return;
      const liveNode = host.nodes.get(state.boundNodeId);
      if (liveNode) applyHeartbeatToLiveNode(liveNode, effectiveFrame, effectiveCaps, Date.now());
      for (const tok of frame.activeLeases) {
        if (tok.state === 'completing') {
          host.leaseMachine.markCompleting(tok.turnId, state.boundNodeId, tok.leaseEpoch);
          const reopened = host.reopened.records.get(tok.turnId);
          if (reopened && reopened.nodeId === state.boundNodeId && reopened.leaseEpoch === tok.leaseEpoch && isActiveLeaseState(reopened.state)) {
            reopened.completing = true;
          }
        }
      }
      conn.send(encodeFrame({ type: 'control.heartbeat_ack', nodeId: state.boundNodeId, ts: Date.now() }));
      if (liveNode) host.opts.onNodeHeartbeat?.(cloneNode(liveNode), effectiveFrame);
    } else if (frame.type === 'turn.ack') {
      if (!frame.accepted && frame.reason !== 'already_running') {
        host.leaseMachine.cancelTurn(frame.turnId, `node_nack:${frame.reason ?? 'rejected'}`, frame.leaseEpoch, now, state.boundNodeId);
      }
      host.opts.onTurnAck?.(frame, state.boundNodeId);
    } else if (frame.type === 'turn.progress') {
      host.opts.onTurnProgress?.(frame, state.boundNodeId);
    } else if (frame.type === 'turn.complete') {
      const completeMeta = {
        ...(frame.outputSha256 !== undefined ? { outputSha256: frame.outputSha256 } : {}),
        ...(frame.sessionId !== undefined ? { sessionId: frame.sessionId } : {}),
        ...(frame.error !== undefined ? { error: frame.error } : {}),
      };
      const res = host.reopened.completeTurnWithReopenedFallback(
        frame.turnId,
        state.boundNodeId,
        frame.leaseEpoch,
        frame.outcome,
        now,
        completeMeta,
      );
      if (res.accepted) {
        host.opts.onTurnComplete?.(frame, state.boundNodeId);
        if (!conn.isOpen()) return;
        conn.send(encodeFrame({ type: 'turn.complete_ack', turnId: frame.turnId, leaseEpoch: frame.leaseEpoch, ts: now }));
      } else if (res.reason === 'already_terminal' && res.lease?.nodeId === state.boundNodeId &&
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
}

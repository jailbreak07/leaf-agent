import crypto from 'node:crypto';
import type { DisconnectReason } from '../../../platform/src/index.ts';
import { startWebSocketPings, type TransportConnection } from '../rfc6455.ts';
import {
  DEFAULT_HELLO_TIMEOUT_MS,
  DEFAULT_MAX_INBOUND_QUEUE_BYTES,
  DEFAULT_MAX_INBOUND_QUEUE_FRAMES,
  type ConnectionAuthScope,
} from './contracts.ts';
import { createFrameProcessor } from './frames.ts';
import { sendErr } from './protocol-helpers.ts';
import type { SessionHost, SessionState } from './session-state.ts';

/** One socket owns its timers, inbound queue and close finalization. */
export function attachSession(
  host: SessionHost,
  conn: TransportConnection,
  authOrAllowedNodeId: string | ConnectionAuthScope | undefined,
  connStartSeq: number,
): void {
  const authScope: ConnectionAuthScope = typeof authOrAllowedNodeId === 'string'
    ? { allowedNodeId: authOrAllowedNodeId }
    : (authOrAllowedNodeId ?? {});
  const allowedNodeId = authScope.allowedNodeId;
  const ownerConnId = crypto.randomUUID();
  host.allConns.add(conn);
  host.connections.open();
  let disconnect: DisconnectReason | undefined;
  conn.onError(() => { disconnect ??= 'socket_error'; });
  host.connByOwnerId.set(ownerConnId, conn);
  if (allowedNodeId !== undefined) host.trackNodeConn(allowedNodeId, conn);
  const state: SessionState = {
    boundNodeId: null,
    trackedHelloNodeId: null,
    helloReceived: false,
    lastActivityAt: host.now(),
  };
  let closeFinalized = false;
  const hasAsyncHooks = Boolean(
    host.opts.onBeforeHelloAck ||
    host.opts.onHelloCommitted ||
    host.opts.onBeforeHeartbeatAck ||
    host.opts.verifyNodeActive,
  );
  const maxInboundQueueFrames =
    typeof host.opts.maxInboundQueueFrames === 'number' &&
    Number.isFinite(host.opts.maxInboundQueueFrames) &&
    host.opts.maxInboundQueueFrames >= 1
      ? Math.floor(host.opts.maxInboundQueueFrames)
      : DEFAULT_MAX_INBOUND_QUEUE_FRAMES;
  const maxInboundQueueBytes =
    typeof host.opts.maxInboundQueueBytes === 'number' &&
    Number.isFinite(host.opts.maxInboundQueueBytes) &&
    host.opts.maxInboundQueueBytes >= 1
      ? Math.floor(host.opts.maxInboundQueueBytes)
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

  conn.onActivity?.(() => { state.lastActivityAt = host.now(); });

  let helloTimer: ReturnType<typeof setTimeout> | null = null;
  const clearHelloTimer = () => {
    if (helloTimer !== null) { clearTimeout(helloTimer); host.helloTimers.delete(helloTimer); helloTimer = null; }
  };
  let idleTimer: ReturnType<typeof setInterval> | null = null;
  const clearIdleTimer = () => {
    if (idleTimer !== null) { clearInterval(idleTimer); host.idleTimers.delete(idleTimer); idleTimer = null; }
  };
  const helloTimeoutMs = host.opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  if (Number.isFinite(helloTimeoutMs) && helloTimeoutMs > 0) {
    helloTimer = setTimeout(() => {
      if (helloTimer !== null) host.helloTimers.delete(helloTimer);
      helloTimer = null;
      if (!state.boundNodeId && !state.helloReceived && conn.isOpen()) {
        sendErr(conn, 'HELLO_TIMEOUT', 'Timed out waiting for node.hello', Date.now());
        conn.close(1008, 'hello_timeout');
      }
    }, helloTimeoutMs);
    helloTimer.unref?.();
    host.helloTimers.add(helloTimer);
  }
  const heartbeatMs = host.opts.heartbeatIntervalMs ?? 15_000;
  const idleTimeoutMs = host.opts.idleTimeoutMs ?? Math.round(2.5 * heartbeatMs);
  const stopWsPing = startWebSocketPings(conn, heartbeatMs, () => { disconnect = 'heartbeat_timeout'; conn.close(1001, 'ping_timeout'); });
  if (Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0) {
    const checkIntervalMs = Math.max(
      10,
      host.opts.idleCheckIntervalMs ?? Math.min(Math.max(10, Math.floor(idleTimeoutMs / 4)), 5_000),
    );
    idleTimer = setInterval(() => {
      if (state.boundNodeId !== null && conn.isOpen() && host.now() - state.lastActivityAt > idleTimeoutMs) {
        clearIdleTimer();
        disconnect = 'heartbeat_timeout';
        conn.close(1001, 'heartbeat_timeout');
      }
    }, checkIntervalMs);
    idleTimer.unref?.();
    host.idleTimers.add(idleTimer);
  }

  const processFrame = createFrameProcessor(host, state, {
    conn, authScope, allowedNodeId, connStartSeq, ownerConnId, heartbeatMs,
    stopWsPing, clearHelloTimer, clearIdleTimer,
  });

  const finalizeClose = (closeReason: string) => {
    if (closeFinalized) return;
    closeFinalized = true;
    clearHelloTimer();
    clearIdleTimer();
    host.allConns.delete(conn);
    host.closeSchedulerByConn.delete(conn);
    host.connByOwnerId.delete(ownerConnId);
    if (allowedNodeId !== undefined) host.untrackNodeConn(allowedNodeId, conn);
    if (state.trackedHelloNodeId !== null) host.untrackNodeConn(state.trackedHelloNodeId, conn);
    if (state.boundNodeId !== null) host.untrackNodeConn(state.boundNodeId, conn);
    if (
      state.trackedHelloNodeId !== null &&
      !host.connsByNode.has(state.trackedHelloNodeId) &&
      !host.activeConns.has(state.trackedHelloNodeId)
    ) {
      host.helloSeqByNode.delete(state.trackedHelloNodeId);
    }
    if (!state.boundNodeId || host.activeConns.get(state.boundNodeId) !== conn) return;
    host.activeConns.delete(state.boundNodeId);
    if (host.activeOwnerConnByNode.get(state.boundNodeId) === ownerConnId) {
      host.activeOwnerConnByNode.delete(state.boundNodeId);
    }
    if (!host.connsByNode.has(state.boundNodeId)) {
      host.helloSeqByNode.delete(state.boundNodeId);
    }
    const node = host.nodes.get(state.boundNodeId);
    if (node) {
      node.connected = false;
      node.status = 'offline';
      host.nodes.delete(state.boundNodeId);
      host.nodes.set(state.boundNodeId, node);
      host.pruneDisconnectedNodes();
    }
    const disconnectedAt = host.now();
    const affected = [
      ...host.leaseMachine.onNodeDisconnected(state.boundNodeId, disconnectedAt),
      ...host.reopened.onReopenedNodeDisconnected(state.boundNodeId, disconnectedAt),
    ];
    host.opts.onNodeDisconnected?.(state.boundNodeId, closeReason, ownerConnId, affected);
  };

  const handleFrameError = (err: unknown): void => {
    host.reportInternalError(state.boundNodeId ? `processFrame:${state.boundNodeId}` : 'processFrame', err);
    if (conn.isOpen()) sendErr(conn, 'INTERNAL_ERROR', 'Internal server error');
  };

  const scheduleClose = (closeReason: string): void => {
    clearHelloTimer();
    clearIdleTimer();
    clearInboundQueue();
    inboundPaused = false;
    if (state.observedCloseReason === undefined) state.observedCloseReason = closeReason;
    if (closeScheduled) return;
    closeScheduled = true;
    const current = state.boundNodeId && host.activeConns.get(state.boundNodeId) === conn;
    const reason = host.closed ? 'server_drain' : disconnect ??
      (state.boundNodeId && !current ? 'superseded' : closeReason === 'credential_revoked' ? 'auth_rejected' :
        !state.boundNodeId ? 'protocol_error' : 'client_abort');
    host.connections.close(reason, current ? state.boundNodeId! : undefined, host.now());
    const runFinalizeClose = (): void => {
      try {
        finalizeClose(closeReason);
      } catch (err) {
        host.reportInternalError(state.boundNodeId ? `finalizeClose:${state.boundNodeId}` : 'finalizeClose', err);
        finalizeClose(closeReason);
      }
    };
    if (!hasAsyncHooks) {
      runFinalizeClose();
      return;
    }
    queueMicrotask(runFinalizeClose);
  };
  host.closeSchedulerByConn.set(conn, scheduleClose);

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
        host.reportInternalError(state.boundNodeId ? `inboundOverflow:${state.boundNodeId}` : 'inboundOverflow', err);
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
    state.lastActivityAt = host.now();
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

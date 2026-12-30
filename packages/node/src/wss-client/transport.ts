import { canonicalizeLeafSigRoutePath, signLeafSigRequest } from '../leaf-sig.ts';
import { encodeFrame, type ControlHelloAckFrame } from '../protocol.ts';
import {
  DEFAULT_WS_HANDSHAKE_TIMEOUT_MS,
  WebSocketHandshakeError,
  isRecoverableAuthFailureReason,
  openNode24WebSocket,
  startWebSocketPings,
  type NodeWebSocketConnection,
  type TransportConnection,
} from '../rfc6455.ts';
import { buildHelloFrame, computeReconnectDelayMs, type ConnectWaiter } from '../wss-client-protocol.ts';
import {
  BACKOFF_WAKE_DRIFT_MS,
  BACKOFF_WAKE_PROBE_MS,
  DEDICATED_WS_REVOKED_CLOSE_CODES,
  STABLE_CONNECTION_MS,
  SUPERSEDED_BACKOFF_STEPS,
  TERMINAL_CREDENTIAL_REVOKED_REASONS,
  UNSUPPORTED_VERSION_BACKOFF_STEPS,
} from './constants.ts';
import type { ClientCapabilities } from './capabilities.ts';
import type { ClientHost } from './contracts.ts';

export class ClientTransport {
  private readonly host: ClientHost;
  private readonly profile: ClientCapabilities;

  constructor(host: ClientHost, profile: ClientCapabilities) {
    this.host = host;
    this.profile = profile;
  }

  handshakeComplete = false;
  lastHelloAck: ControlHelloAckFrame | null = null;
  connecting = false;
  private connectEpoch = 0;
  private connectAbort: AbortController | null = null;
  private stopWsPing?: () => void;
  closed = false;
  private reconnectDisabled = false;
  private reconnectAttempt = 0;
  private connectedAt = 0;
  private hasConnectedOnce = false;
  private disconnectedSinceLastHelloAck = false;
  private superseded = false;
  private unsupportedVersion = false;
  private connectStarted = false;
  private backoffWakeProbe: ReturnType<typeof setInterval> | null = null;
  private helloAckTimer: ReturnType<typeof setTimeout> | null = null;
  private connectWaiters: ConnectWaiter[] = [];

  connect(timeoutMs = 15_000): Promise<ControlHelloAckFrame> {
    this.closed = false;
    this.reconnectDisabled = false;
    this.connectStarted = true;
    this.clearReconnectTimer();
    if (this.host.isConnected() && this.lastHelloAck) {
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

  clearHelloAckTimer(): void {
    if (this.helloAckTimer !== null) { clearTimeout(this.helloAckTimer); this.helloAckTimer = null; }
  }

  clearReconnectTimer(): void {
    if (this.host.reconnectTimer !== null) { clearTimeout(this.host.reconnectTimer); this.host.reconnectTimer = null; }
    if (this.backoffWakeProbe !== null) { clearInterval(this.backoffWakeProbe); this.backoffWakeProbe = null; }
  }

  abortHandshake(reason: string): void {
    this.connectEpoch += 1;
    this.connecting = false;
    this.connectAbort?.abort(new Error(reason));
    this.connectAbort = null;
  }

  /** Prevents future automatic reconnects and cancels any pending reconnect timer without tearing down active turns. */
  disableReconnect(): void {
    this.reconnectDisabled = true;
    this.clearReconnectTimer();
    if (!this.host.conn) {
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
    this.host.expireWorktreeTurns(this.host.now());
    if (this.reconnectDisabled) return;
    this.reconnectAttempt = 0;
    if (this.host.conn) {
      this.forceReconnect(reason, true);
      return;
    }
    this.clearReconnectTimer();
    if (this.connecting) this.abortHandshake(reason);
    if (this.connectStarted) {
      void this.establishConnection();
    }
  }

  buildConnectHeaders(): Record<string, string> {
    const connectHeaders: Record<string, string> = { ...(this.host.opts.headers ?? {}) };
    if (this.host.opts.privateKeyPem && !Object.keys(connectHeaders).some((k) => k.toLowerCase() === 'authorization')) {
      const canonical = canonicalizeLeafSigRoutePath(this.host.opts.url);
      connectHeaders.Authorization = signLeafSigRequest({
        method: 'GET', path: canonical.ok ? canonical.path : this.host.opts.url, nodeId: this.host.nodeId,
        privateKeyPem: this.host.opts.privateKeyPem, ts: this.host.now(),
      }).authorization;
    } else if (this.host.opts.authToken && !Object.keys(connectHeaders).some((k) => k.toLowerCase() === 'authorization')) {
      connectHeaders.Authorization = `Bearer ${this.host.opts.authToken}`;
    }
    return connectHeaders;
  }

  async establishConnection(): Promise<void> {
    if (this.closed || this.reconnectDisabled || this.connecting || (this.host.conn !== null && this.host.conn.isOpen())) return;
    const epoch = ++this.connectEpoch;
    this.connecting = true;
    const connectAbort = new AbortController();
    this.connectAbort = connectAbort;
    const handshakeTimeoutMs = this.host.opts.handshakeTimeoutMs ?? DEFAULT_WS_HANDSHAKE_TIMEOUT_MS;
    let conn: NodeWebSocketConnection;
    let connectHeaders: Record<string, string>;
    try {
      if (this.host.opts.beforeConnect) {
        await this.host.opts.beforeConnect(this.reconnectAttempt);
        if (this.closed || epoch !== this.connectEpoch) return;
      }
      connectHeaders = this.buildConnectHeaders();
    } catch {
      if (epoch === this.connectEpoch) { this.connecting = false; this.connectAbort = null; }
      if (!this.closed && epoch === this.connectEpoch) {
        this.host.opts.onConnectError?.('auth_header_error');
        this.scheduleReconnect();
      }
      return;
    }
    try {
      conn = await openNode24WebSocket(this.host.opts.url, {
        authToken: this.host.opts.privateKeyPem ? undefined : this.host.opts.authToken,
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
          this.host.opts.onDisconnected?.(`${explicitReason}:http_${rejectedStatus}`);
          if (!this.closed && !this.reconnectDisabled) this.scheduleReconnect();
          return;
        }
        if (!explicitReason) {
          // Never latch permanent credential revocation on bare or proxy/WAF/CDN HTTP 403
          // responses (e.g. Cloudflare/Nginx maintenance text/html or empty 403 without Leaf's
          // explicit revocation header/JSON code); retry with bounded exponential backoff instead.
          if (rejectedStatus === 403) {
            this.host.opts.onDisconnected?.('proxy_forbidden:http_403');
            if (!this.closed && !this.reconnectDisabled) this.scheduleReconnect();
            return;
          }
          const isProxyWwwAuth =
            Boolean(rejectedWwwAuthenticate) && !/^(?:leafsig|bearer)\b/i.test(rejectedWwwAuthenticate!);
          const isNonLeafProxyBody = Boolean(rejectedContentType);
          if (isProxyWwwAuth || isNonLeafProxyBody) {
            this.host.opts.onDisconnected?.('proxy_auth_required:http_401');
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
        this.host.opts.onDisconnected?.(reason);
        return;
      }
      const code = (err as NodeJS.ErrnoException | null)?.code;
      this.host.opts.onConnectError?.(typeof code === 'string' && code ? code : 'connect_failed');
      this.scheduleReconnect();
      return;
    } finally {
      if (epoch === this.connectEpoch) { this.connecting = false; this.connectAbort = null; }
    }
    if (this.closed || epoch !== this.connectEpoch) {
      try { conn.close(1001, 'stale_connect'); } catch { /* ignore */ }
      return;
    }

    this.host.conn = conn; this.handshakeComplete = false;
    this.stopWsPing = startWebSocketPings(conn, this.host.opts.heartbeatIntervalMs ?? 15_000, () => {
      if (this.host.conn === conn) this.forceReconnect('ws_ping_timeout', true);
    });
    this.profile.heartbeat.resetTransport();
    conn.onMessage((raw) => this.host.handleMessage(conn, raw));
    conn.onClose((code, reason) => {
      if (this.host.conn !== conn) return;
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
        this.host.opts.onDisconnected?.('credential_revoked');
        return;
      }
      this.resetDisconnectedTransport();
      if (reason === 'superseded_by_reconnect') this.superseded = true;
      const retryDelayMs = this.scheduleReconnect();
      this.host.opts.onDisconnected?.(reason || 'transport_closed', retryDelayMs);
    });
    const effectiveStatus = this.profile.draining ? 'draining' : this.profile.nodeStatus;
    const effectiveManifest = this.profile.buildEffectiveManifestForHeartbeat();
    this.clearHelloAckTimer();
    this.helloAckTimer = setTimeout(() => {
      this.helloAckTimer = null;
      if (this.host.conn === conn && !this.handshakeComplete) this.forceReconnect('hello_ack_timeout');
    }, Math.max(1, Math.floor(handshakeTimeoutMs)));
    this.helloAckTimer.unref?.();
    try {
      conn.send(encodeFrame(buildHelloFrame({
        nodeId: this.host.nodeId, os: this.host.opts.os, arch: this.host.opts.arch, onlyIfVacant: this.superseded,
        runtimes: this.host.getRuntimes(), activeLeases: this.host.getActiveLeaseTokens(),
        effectiveStatus, placement: this.host.opts.placement, capabilities: this.profile.buildEffectiveCapabilities(this.profile.capabilities),
        transportMode: this.host.opts.transportMode, manifestRev: this.profile.manifestRev,
        effectiveManifest, features: this.profile.buildEffectiveFeatures(this.host.opts.getFeatures?.() ?? this.host.opts.features),
        appVersion: this.host.opts.appVersion, nodeSha: this.host.opts.nodeSha,
      })));
      this.profile.lastSentManifestRev = this.profile.manifestRev;
    } catch {
      this.forceReconnect('hello_send_error');
    }
  }
  handleUnsupportedVersion(conn: TransportConnection, detail?: string): void {
    if (this.host.conn !== conn) return;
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
    this.host.opts.onDisconnected?.('unsupported_protocol_version', retryDelayMs);
  }

  resetDisconnectedTransport(): void {
    this.stopWsPing?.(); this.stopWsPing = undefined;
    if (this.hasConnectedOnce || this.host.conn !== null) {
      this.disconnectedSinceLastHelloAck = true;
    }
    // A successful hello alone can be part of a rapid disconnect loop.
    if (this.handshakeComplete && this.host.now() - this.connectedAt >= STABLE_CONNECTION_MS) {
      this.reconnectAttempt = 0;
    }
    this.clearHelloAckTimer();
    this.host.suspendWorktreeTurns();
    this.host.conn = null; this.handshakeComplete = false; this.lastHelloAck = null; this.profile.lastSentManifestRev = undefined;
    this.profile.heartbeat.resetTransport();
  }

  forceReconnect(reason: string, immediate = false): void {
    const conn = this.host.conn;
    if (!conn) return;
    this.resetDisconnectedTransport();
    try {
      if (conn.destroy) conn.destroy(reason);
      else conn.close(1001, reason);
    } catch { /* ignore */ }
    this.host.opts.onDisconnected?.(reason);
    if (!this.closed && !this.reconnectDisabled) {
      if (immediate) {
        this.clearReconnectTimer();
        void this.establishConnection();
      } else {
        this.scheduleReconnect();
      }
    }
  }

  scheduleReconnect(): number | undefined {
    if (this.closed || this.reconnectDisabled || this.host.reconnectTimer !== null) return;
    const extraSteps = this.unsupportedVersion
      ? UNSUPPORTED_VERSION_BACKOFF_STEPS
      : this.superseded
        ? SUPERSEDED_BACKOFF_STEPS
        : 0;
    const attempt = this.reconnectAttempt + extraSteps;
    const delay = computeReconnectDelayMs(attempt, this.host.opts.reconnectBaseMs, this.host.opts.reconnectMaxMs);
    this.reconnectAttempt += 1;
    // Keep the reconnect timer ref'd while the client is active so standalone CLI processes
    // (e.g. `leaf node connect` in remote-cas mode) stay alive across disconnects instead of
    // exiting with Node exit code 13 (`Detected unsettled top-level await`). `close()` and
    // `disableReconnect()` clear this timer cleanly on shutdown or fatal revocation.
    this.host.reconnectTimer = setTimeout(() => {
      this.clearReconnectTimer();
      void this.establishConnection();
    }, delay);
    // Heartbeat watchdogs stop while offline. A suspended timer can still have most
    // of its backoff left when the wall clock advances across sleep.
    if (delay > BACKOFF_WAKE_PROBE_MS) {
      let lastTick = this.host.now();
      this.backoffWakeProbe = setInterval(() => {
        const now = this.host.now();
        if (now - lastTick > BACKOFF_WAKE_PROBE_MS + BACKOFF_WAKE_DRIFT_MS) {
          this.host.notifySystemWake('clock_jump_sleep');
        }
        lastTick = now;
      }, BACKOFF_WAKE_PROBE_MS);
      this.backoffWakeProbe.unref?.();
    }
    return delay;
  }

  acceptHello(frame: ControlHelloAckFrame): boolean {
    this.clearHelloAckTimer();
    const isTransportReconnect = this.hasConnectedOnce && this.disconnectedSinceLastHelloAck;
    if (!this.handshakeComplete) this.connectedAt = this.host.now();
    this.handshakeComplete = true; this.lastHelloAck = frame;
    this.hasConnectedOnce = true;
    this.disconnectedSinceLastHelloAck = false;
    this.superseded = false;
    this.unsupportedVersion = false;
    return isTransportReconnect;
  }

  resolveWaiters(frame: ControlHelloAckFrame): void {
    const waiters = this.connectWaiters; this.connectWaiters = [];
    for (const w of waiters) { if (w.timer) clearTimeout(w.timer); w.resolve(frame); }
  }

  stop(reason: string): void {
    this.closed = true; this.connectStarted = false; this.profile.lastSentManifestRev = undefined;
    this.abortHandshake(reason);
    this.stopWsPing?.(); this.stopWsPing = undefined;
    this.clearHelloAckTimer();
    this.profile.heartbeat.close();
    this.clearReconnectTimer();
  }

  rejectWaiters(): void {
    const waiters = this.connectWaiters; this.connectWaiters = [];
    for (const w of waiters) { if (w.timer) clearTimeout(w.timer); w.reject(new Error('LeafNodeClient closed')); }
  }
}

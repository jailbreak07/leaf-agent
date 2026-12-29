// Per-server transport counters. Correlation keys are bounded, ephemeral and
// never leave the process in diagnostics. A rejected handshake was never active.
export type DisconnectReason = 'server_drain' | 'client_abort' | 'socket_error' | 'auth_rejected'
  | 'heartbeat_timeout' | 'sync_reset' | 'backpressure' | 'superseded' | 'server_error' | 'protocol_error';
type Disconnect = { at: number; reason: DisconnectReason };

export class ConnectionMetrics {
  private active = 0;
  private totalDisconnects = 0;
  private rejected = 0;
  private readonly reasons: Record<DisconnectReason, number> = {
    server_drain: 0, client_abort: 0, socket_error: 0, auth_rejected: 0, heartbeat_timeout: 0,
    sync_reset: 0, backpressure: 0, superseded: 0, server_error: 0, protocol_error: 0,
  };
  private readonly gaps = { silent_under_5s: 0, visible_over_5s: 0 };
  private lastDisconnect: Disconnect | null = null;
  private readonly recent = new Map<string, Disconnect>();

  open(): void { this.active++; }

  reject(): void {
    this.rejected++;
    this.reasons.auth_rejected++;
    this.lastDisconnect = { at: Date.now(), reason: 'auth_rejected' };
  }

  close(reason: DisconnectReason, key?: string, at = Date.now()): void {
    this.active--;
    this.totalDisconnects++;
    this.reasons[reason]++;
    this.lastDisconnect = { at, reason };
    if (!key) return;
    this.recent.delete(key);
    if (this.recent.size >= 256) this.recent.delete(this.recent.keys().next().value!);
    this.recent.set(key, this.lastDisconnect);
  }

  resume(key: string, now: number): void {
    const previous = this.recent.get(key);
    if (previous) {
      this.recordGap(Math.max(0, now - previous.at));
      this.recent.delete(key);
    }
  }

  recordGap(ms: number): void { this.gaps[ms < 5000 ? 'silent_under_5s' : 'visible_over_5s']++; }

  correlate(key: string, heartbeatExpired: boolean): Disconnect | null {
    const event = this.recent.get(key);
    if (!event) return null;
    // Only the SSE reader can tell us it closed because pings stopped.
    if (heartbeatExpired && event.reason === 'client_abort') {
      this.reasons.client_abort--;
      this.reasons.heartbeat_timeout++;
      event.reason = 'heartbeat_timeout';
    }
    return { ...event };
  }

  snapshot() {
    return {
      active: this.active, totalDisconnects: this.totalDisconnects, rejected: this.rejected,
      reasons: { ...this.reasons }, reconnectGaps: { ...this.gaps },
      lastDisconnect: this.lastDisconnect && { ...this.lastDisconnect },
    };
  }
}

import { sanitizeOutboundText } from '../guardrails/outbound-redaction-guard.ts';
import { encodeFrame, type NodeStatus, type RuntimeCapability } from '../protocol.ts';
import { remoteRuntimeId } from '../setup/drivers.ts';
import {
  NodeHeartbeatController,
  applyDegradedRuntimeHealth,
  buildEffectiveManifest,
  buildHeartbeatFrame,
  cloneRuntimeCapability,
  type FlushHeartbeatOptions,
} from '../wss-client-protocol.ts';
import type { ClientHost } from './contracts.ts';

export class ClientCapabilities {
  private readonly host: ClientHost;

  constructor(host: ClientHost) {
    this.host = host;
    const { opts } = host;
    this.runtimes = (opts.runtimes ?? []).map((r) => cloneRuntimeCapability(r));
    this.capabilities = opts.capabilities !== undefined ? [...opts.capabilities] : undefined;
    this.manifestRev = opts.manifestRev;
    this.capabilityManifest = opts.capabilityManifest !== undefined ? structuredClone(opts.capabilityManifest) : undefined;
    this.nodeStatus = opts.status;
    this.draining = opts.status === 'draining';
    this.heartbeat = new NodeHeartbeatController(
      {
        now: this.host.now,
        isClosed: () => this.host.closed,
        isConnected: () => this.host.isConnected(),
        sendRaw: (encoded) => { this.host.conn!.send(encoded); },
        buildPeriodicHeartbeatEncoded: () => {
          this.host.opts.onPeriodicHeartbeat?.();
          this.pruneExpiredAuthQuarantines();
          const effectiveStatus = this.draining ? 'draining' : this.nodeStatus;
          const hasPendingManifest = this.manifestRev !== undefined && this.manifestRev !== this.lastSentManifestRev;
          const effectiveManifest = hasPendingManifest ? this.buildEffectiveManifestForHeartbeat() : undefined;
          const effectiveCaps = hasPendingManifest ? this.buildEffectiveCapabilities(this.capabilities) : undefined;
          const encoded = encodeFrame(buildHeartbeatFrame({
            nodeId: this.host.nodeId, runtimes: this.host.getRuntimes(), activeLeases: this.host.getActiveLeaseTokens(),
            features: this.buildEffectiveFeatures(this.host.opts.getFeatures?.()),
            status: effectiveStatus, drainReason: effectiveStatus === 'draining' ? this.drainReason : undefined,
            ...(hasPendingManifest && effectiveCaps !== undefined ? { capabilities: effectiveCaps } : {}),
            ...(hasPendingManifest ? { manifestRev: this.manifestRev } : {}),
            ...(hasPendingManifest && effectiveManifest !== undefined ? { capabilityManifest: effectiveManifest } : {}),
          }));
          return hasPendingManifest ? { encoded, manifestRev: this.manifestRev } : encoded;
        },
        onManifestSent: (rev) => {
          this.lastSentManifestRev = rev;
          if (!this.degraded && this.manifestRev === rev) {
            this.hadDegradedManifestOverlay = false;
          }
        },
        onForceReconnect: (reason) => this.host.forceReconnect(reason),
        watchdogIntervalMs: opts.watchdogIntervalMs,
      },
      opts.heartbeatIntervalMs ?? 15_000,
    );
  }

  readonly runtimes: RuntimeCapability[];
  readonly heartbeat: NodeHeartbeatController;
  capabilities: string[] | undefined;
  manifestRev: number | undefined;
  lastSentManifestRev: number | undefined;
  capabilityManifest: Record<string, unknown> | undefined;
  nodeStatus: NodeStatus | undefined;
  draining = false;
  drainReason: string | undefined;
  degraded = false;
  degradedReason: string | undefined;
  readonly degradedCapabilities = new Set<string>();
  readonly authQuarantinedRuntimes = new Map<string, number>();
  hadDegradedManifestOverlay = false;

  isDraining(): boolean { return this.draining; }
  markDegraded(reason: string, capabilities?: readonly string[], opts: { immediate?: boolean; timeoutMs?: number } = {}): Promise<boolean> {
    this.degraded = true;
    if (this.capabilityManifest === undefined) this.hadDegradedManifestOverlay = true;
    const safeReason = sanitizeOutboundText(reason, 256).trim();
    if (safeReason) this.degradedReason = safeReason;
    for (const cap of capabilities ?? []) if (cap.trim()) this.degradedCapabilities.add(cap.trim());
    this.manifestRev = (this.manifestRev ?? 0) + 1;
    return this.host.flushHeartbeat({ includeManifest: true, immediate: opts.immediate ?? true, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
  }
  clearDegraded(capabilities?: readonly string[]): void {
    const prevDegraded = this.degraded;
    const prevCount = this.degradedCapabilities.size;
    const prevQuarantineCount = this.authQuarantinedRuntimes.size;
    if (!capabilities || capabilities.length === 0) {
      this.degraded = false;
      this.degradedReason = undefined;
      this.degradedCapabilities.clear();
      this.authQuarantinedRuntimes.clear();
    } else {
      for (const cap of capabilities) {
        const trimmed = cap.trim();
        this.degradedCapabilities.delete(trimmed);
        const stripped = trimmed.replace(/^cli(?:-auth)?:/i, '').trim();
        if (stripped) this.authQuarantinedRuntimes.delete(remoteRuntimeId(stripped));
      }
      if (this.degradedCapabilities.size === 0) {
        this.degraded = false;
        this.degradedReason = undefined;
      }
    }
    if (
      prevDegraded !== this.degraded ||
      prevCount !== this.degradedCapabilities.size ||
      prevQuarantineCount !== this.authQuarantinedRuntimes.size
    ) {
      this.manifestRev = (this.manifestRev ?? 0) + 1;
    }
  }
  pruneExpiredAuthQuarantines(): void {
    if (this.authQuarantinedRuntimes.size === 0) return;
    const nowMs = this.host.now();
    const expiredCaps: string[] = [];
    for (const [rtId, expiresAt] of this.authQuarantinedRuntimes) {
      if (expiresAt <= nowMs) {
        this.authQuarantinedRuntimes.delete(rtId);
        expiredCaps.push(`cli:${rtId}`, `cli-auth:${rtId}`);
      }
    }
    if (expiredCaps.length > 0) {
      this.host.clearDegraded(expiredCaps);
    }
  }
  isRuntimeAuthQuarantined(agentType: string): boolean {
    const trimmed = agentType.trim();
    if (!trimmed || trimmed === 'default') return false;
    const exp = this.authQuarantinedRuntimes.get(remoteRuntimeId(trimmed));
    return exp !== undefined && exp > this.host.now();
  }
  buildEffectiveCapabilities(baseCaps: readonly string[] | undefined): string[] | undefined {
    this.pruneExpiredAuthQuarantines();
    if (baseCaps === undefined) return undefined;
    if (this.authQuarantinedRuntimes.size === 0) return [...baseCaps];
    return baseCaps.filter((cap) => {
      const m = /^cli(?:-auth)?:(.+)$/i.exec(cap.trim());
      return !m || !this.isRuntimeAuthQuarantined(m[1]!);
    });
  }
  buildEffectiveFeatures(baseFeatures: readonly string[] | undefined): string[] | undefined {
    this.pruneExpiredAuthQuarantines();
    if (baseFeatures === undefined) return undefined;
    if (this.authQuarantinedRuntimes.size === 0) return [...baseFeatures];
    return baseFeatures.filter((feat) => {
      const parts = feat.split(':');
      return parts[0] !== 'sandbox' || !parts[1] || !this.isRuntimeAuthQuarantined(parts[1]);
    });
  }
  setDraining(draining: boolean, drainReason?: string): void {
    this.draining = draining;
    if (draining) { this.nodeStatus = 'draining'; this.drainReason = drainReason?.trim() ? drainReason.trim() : undefined; }
    else { this.drainReason = undefined; if (this.nodeStatus === 'draining') this.nodeStatus = 'online'; }
  }
  getRuntimes(): RuntimeCapability[] {
    this.pruneExpiredAuthQuarantines();
    const applyAuthQuarantine = (rt: RuntimeCapability): RuntimeCapability =>
      this.isRuntimeAuthQuarantined(rt.agentType)
        ? { ...rt, health: 'degraded', availableConcurrency: 0 }
        : rt;
    if (this.host.opts.getRuntimes) {
      return this.host.opts.getRuntimes().map((r) => {
        const pending = this.host.pendingDispatchCountByAgent.get(r.agentType) ?? 0;
        const availableConcurrency = Math.max(0, Math.min(r.maxConcurrency, r.availableConcurrency - pending));
        return applyAuthQuarantine(
          applyDegradedRuntimeHealth(cloneRuntimeCapability(r, availableConcurrency), this.degraded, this.degradedCapabilities),
        );
      });
    }
    return this.runtimes.map((r) =>
      applyAuthQuarantine(applyDegradedRuntimeHealth(cloneRuntimeCapability(r), this.degraded, this.degradedCapabilities)),
    );
  }
  updateCapabilities(update: { capabilities?: readonly string[]; manifestRev?: number; capabilityManifest?: Record<string, unknown> }): void {
    const nextCapabilities = update.capabilities !== undefined ? [...update.capabilities] : undefined;
    const nextManifest = update.capabilityManifest !== undefined ? structuredClone(update.capabilityManifest) : undefined;
    encodeFrame(buildHeartbeatFrame({
      nodeId: this.host.nodeId, runtimes: [], activeLeases: [],
      capabilities: nextCapabilities, manifestRev: update.manifestRev, capabilityManifest: nextManifest,
    }));
    if (nextCapabilities !== undefined) this.capabilities = nextCapabilities;
    if (update.manifestRev !== undefined) this.manifestRev = update.manifestRev;
    if (nextManifest !== undefined) this.capabilityManifest = nextManifest;
    // Runtime availability can change without a config revision, even while
    // waiting for hello_ack. Keep the new view pending until sent.
    if (nextCapabilities !== undefined || nextManifest !== undefined) this.lastSentManifestRev = undefined;
  }
  sendCapabilityHeartbeat(opts: {
    capabilities?: readonly string[]; manifestRev?: number; capabilityManifest?: Record<string, unknown>;
    status?: 'online' | 'draining'; drainReason?: string; timeoutMs?: number;
  } = {}): Promise<boolean> {
    return this.sendCapabilityHeartbeatInternal(opts, true);
  }

  sendCapabilityHeartbeatInternal(
    opts: {
      capabilities?: readonly string[]; manifestRev?: number; capabilityManifest?: Record<string, unknown>;
      status?: 'online' | 'draining'; drainReason?: string; timeoutMs?: number;
    },
    persistManifest: boolean,
  ): Promise<boolean> {
    const nextDraining = opts.status === 'draining' ? true : opts.status === 'online' ? false : this.draining;
    const nextNodeStatus = opts.status !== undefined ? opts.status : this.nodeStatus;
    const nextDrainReason = opts.status === 'online' ? undefined : opts.drainReason !== undefined ? (opts.drainReason.trim() || undefined) : this.drainReason;
    const effectiveStatus = opts.status ?? (nextDraining ? 'draining' : nextNodeStatus);
    const effectiveDrainReason = effectiveStatus === 'draining' ? (opts.drainReason?.trim() || nextDrainReason) : undefined;
    const nextCapabilities = opts.capabilities !== undefined ? [...opts.capabilities] : undefined;
    const wireCapabilities = nextCapabilities !== undefined ? this.buildEffectiveCapabilities(nextCapabilities) : undefined;
    const baseManifest = opts.capabilityManifest !== undefined ? structuredClone(opts.capabilityManifest) : undefined;
    let wireManifest: Record<string, unknown> | undefined;
    let encoded: string;
    try {
      // Preserve protocol-level rejection for caller-supplied manifests before
      // the outbound guard redacts the effective copy used on the wire.
      if (baseManifest !== undefined) {
        encodeFrame(buildHeartbeatFrame({
          nodeId: this.host.nodeId,
          runtimes: [],
          activeLeases: [],
          capabilityManifest: baseManifest,
        }));
      }
      wireManifest = persistManifest
        ? (baseManifest !== undefined ? this.buildEffectiveManifestForHeartbeat(baseManifest) : undefined)
        : baseManifest;
      encoded = encodeFrame(buildHeartbeatFrame({
        nodeId: this.host.nodeId, runtimes: this.host.getRuntimes(), activeLeases: this.host.getActiveLeaseTokens(),
        features: this.buildEffectiveFeatures(this.host.opts.getFeatures?.()),
        status: effectiveStatus, drainReason: effectiveDrainReason, capabilities: wireCapabilities,
        manifestRev: opts.manifestRev, capabilityManifest: wireManifest,
      }));
    } catch (err) { return Promise.reject(err); }
    if (persistManifest && nextCapabilities !== undefined) this.capabilities = nextCapabilities;
    if (opts.manifestRev !== undefined) this.manifestRev = opts.manifestRev;
    if (persistManifest && baseManifest !== undefined) this.capabilityManifest = baseManifest;
    this.draining = nextDraining; this.nodeStatus = nextNodeStatus; this.drainReason = nextDrainReason;
    return this.heartbeat.dispatchHeartbeatAndWait(encoded, opts.timeoutMs ?? 5_000, opts.manifestRev);
  }

  buildEffectiveManifestForHeartbeat(baseOverride?: Record<string, unknown>): Record<string, unknown> | undefined {
    this.pruneExpiredAuthQuarantines();
    const manifest = buildEffectiveManifest({
      source: baseOverride !== undefined ? baseOverride : this.capabilityManifest,
      degraded: this.degraded,
      degradedReason: this.degradedReason,
      degradedCapabilities: this.degradedCapabilities,
      emitEmptyOnClear: this.hadDegradedManifestOverlay && !this.degraded && baseOverride === undefined && this.capabilityManifest === undefined,
    });
    if (manifest && this.authQuarantinedRuntimes.size > 0 && manifest.turnCapabilities && typeof manifest.turnCapabilities === 'object') {
      const grants = manifest.turnCapabilities as Record<string, unknown>;
      manifest.turnCapabilities = Object.fromEntries(
        Object.entries(grants).filter(([id]) => !this.isRuntimeAuthQuarantined(id)),
      );
    }
    return manifest;
  }

  flushHeartbeat(opts: FlushHeartbeatOptions = {}): Promise<boolean> {
    return this.heartbeat.scheduleFlush(opts, (runOpts) => {
      if (!runOpts.includeManifest) return this.host.sendHeartbeatNow(runOpts.status, runOpts.drainReason, runOpts.timeoutMs);
      const manifest = this.buildEffectiveManifestForHeartbeat();
      return this.sendCapabilityHeartbeatInternal({
        ...(this.capabilities !== undefined ? { capabilities: this.capabilities } : {}),
        ...(this.manifestRev !== undefined ? { manifestRev: this.manifestRev } : {}),
        ...(manifest !== undefined ? { capabilityManifest: manifest } : {}),
        ...(runOpts.status !== undefined ? { status: runOpts.status } : {}),
        ...(runOpts.drainReason !== undefined ? { drainReason: runOpts.drainReason } : {}),
        ...(runOpts.timeoutMs !== undefined ? { timeoutMs: runOpts.timeoutMs } : {}),
      }, false);
    });
  }

  sendHeartbeatNow(status?: 'online' | 'draining', drainReasonOrTimeout?: string | number, timeoutMsArg = 5_000): Promise<boolean> {
    const drainReason = typeof drainReasonOrTimeout === 'string' ? drainReasonOrTimeout : undefined;
    const timeoutMs = typeof drainReasonOrTimeout === 'number' ? drainReasonOrTimeout : timeoutMsArg;
    if (status === 'draining') { this.draining = true; this.nodeStatus = 'draining'; if (drainReason !== undefined) this.drainReason = drainReason.trim() || undefined; }
    else if (status === 'online') { this.draining = false; this.nodeStatus = 'online'; this.drainReason = undefined; }
    else if (drainReason !== undefined) { this.drainReason = drainReason.trim() || undefined; }
    if (!this.host.isConnected() || !this.host.conn) return Promise.resolve(false);
    const effectiveStatus = status ?? (this.draining ? 'draining' : this.nodeStatus);
    const effectiveDrainReason = effectiveStatus === 'draining' ? (drainReason?.trim() || this.drainReason) : undefined;
    let encoded: string;
    try {
      encoded = encodeFrame(buildHeartbeatFrame({
        nodeId: this.host.nodeId, runtimes: this.host.getRuntimes(), activeLeases: this.host.getActiveLeaseTokens(),
        features: this.buildEffectiveFeatures(this.host.opts.getFeatures?.()),
        status: effectiveStatus, drainReason: effectiveDrainReason,
      }));
    } catch { return Promise.resolve(false); }
    return this.heartbeat.dispatchHeartbeatAndWait(encoded, timeoutMs);
  }
}

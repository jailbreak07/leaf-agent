import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { GatewayChannelManager } from '../channel-manager.ts';
import { allowDevCorsRequest } from '../routes/context.ts';
import { invalidateResponseCacheDomain } from '../routes/response-cache.ts';
import { handleGatewayRequest, type RouteContext } from '../routes.ts';
import { recordRecentGatewayError } from '../../../platform/src/index.ts';
import { registerNodeDispatchMetricsProvider } from '../routes/agents-and-ops.ts';

function devCorsOrigins(raw = ''): Set<string> {
  return new Set(raw.split(',').map(item => item.trim()).filter(origin => {
    if (!URL.canParse(origin)) return false;
    const url = new URL(origin);
    return url.origin === origin && ['http:', 'https:'].includes(url.protocol) &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  }));
}

function handleDevCors(req: IncomingMessage, res: ServerResponse, origins: Set<string>): boolean {
  if (!origins.size || !req.url?.startsWith('/api/')) return false;
  res.setHeader('Vary', 'Origin');
  const origin = req.headers.origin;
  if (!origin || !origins.has(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  if (req.method !== 'OPTIONS') {
    allowDevCorsRequest(req);
    return false;
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Accept, Authorization, Content-Type, Last-Event-ID, X-Leaf-Click, X-Leaf-Db-Epoch');
  res.writeHead(204);
  res.end();
  return true;
}

export function setupGatewayTail(this: any, turns: any, opts: any, initialPlugins: any, skipAutoDiscoverPlugins: boolean): void {
  this.nodeTurnDispatcher = turns.dispatcher;
    this.nodeTurnRuntime = turns.runtime;
    this.nodeTurnResultStore = turns.resultStore;
    this.closeTurnStorage = turns.closeStorage;
    registerNodeDispatchMetricsProvider(this.store, () => {
      const m = this.nodeTurnRuntime?.getMetrics();
      if (!m) return undefined;
      return { mode: m.mode, running: m.running, dispatchedCount: m.dispatchedCount, skippedCount: m.skippedCount, failedDispatchCount: m.failedDispatchCount, inFlightCount: m.inFlightGuardedActors, stickyBindings: m.stickyActors, backedOffActors: m.backedOffActors, nackCooldownNodes: m.nackCooledRuntimes, lastDispatchedAt: m.lastDispatchedAt, lastError: m.lastError };
    });

    this.channelManager = new GatewayChannelManager({
      config: this.config,
      env: this.env,
      store: this.store,
      adapters: this.adapters,
      outbound: this.outbound,
      imStateStore: this.imStateStore,
      vaultStore: this.channelVault,
      initialPlugins,
      skipAutoDiscoverPlugins,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      isLiveWakeupActive: () => Boolean(this.unsubscribeLive) || typeof this.bridge.subscribeLive === 'function',
      createAdapterContext: () => this.createAdapterContext(),
      connectorScope: this.connectorScope,
      onChannelsChanged: () => {
        invalidateResponseCacheDomain(this.store, 'bootstrap');
      },
    });

    const ctx: RouteContext = {
      config: this.config,
      env: this.env,
      store: this.store,
      bridge: this.bridge,
      nodeBridge: this.nodeBridge,
      nodeTurnDispatcher: this.nodeTurnDispatcher,
      nodeTurnRuntime: this.nodeTurnRuntime,
      nodeCas: this.nodeCas,
      ...(opts.nodeCasMaxBytes !== undefined ? { nodeCasMaxBytes: opts.nodeCasMaxBytes } : {}),
      auth: this.auth,
      adapters: this.adapters,
      outbound: this.outbound,
      channels: this.channelManager,
      startedAt: this.startedAt,
      settingsOverlay: this.settingsOverlay,
      settingsStore: this.settingsStore,
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      cliEnvironmentReady: opts.cliEnvironmentReady,
      ...(opts.probeCliModels ? { probeCliModels: opts.probeCliModels } : {}),
      ...(opts.runCliOnboardingAction ? { runCliOnboardingAction: opts.runCliOnboardingAction } : {}),
      ...(opts.onSlotReauthenticated ? { onSlotReauthenticated: opts.onSlotReauthenticated } : {}),
      ...(opts.onUpdateDrainChange ? { onUpdateDrainChange: opts.onUpdateDrainChange } : {}),
      ...(opts.scanLocalOnboardingTools ? { scanLocalOnboardingTools: opts.scanLocalOnboardingTools } : {}),
      activeSseCloseFns: this.activeSseCloseFns,
      slowRequestThresholdMs: opts.slowRequestThresholdMs,
      slowLog: opts.slowLog,
      latencyTracker: this.latencyTracker,
      eventLoopDelay: this.eventLoopDelay,
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.deliverableCapTtlMs !== undefined ? { deliverableCapTtlMs: opts.deliverableCapTtlMs } : {}),
    };

    const devOrigins = devCorsOrigins(this.env.LEAF_DEV_CORS_ORIGINS);
    this.server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      if (handleDevCors(req, res, devOrigins)) return;
      if (this.closed && !res.headersSent) {
        res.setHeader('Connection', 'close');
      }
      const onSettled = () => {
        res.off('finish', onSettled);
        res.off('close', onSettled);
        if (this.closed) this.server.closeIdleConnections?.();
      };
      res.once('finish', onSettled);
      res.once('close', onSettled);
      handleGatewayRequest(ctx, req, res).then(() => {
        if (this.closed && this.activeSseCloseFns.size > 0) {
          for (const closeSse of [...this.activeSseCloseFns]) closeSse();
          this.activeSseCloseFns.clear();
        }
      }).catch((err) => {
        if (!res.writableEnded && !res.destroyed) { try { res.destroy(); } catch { /* ignore */ } }
        const errorText = err instanceof Error ? err.message : String(err);
        const ts = Date.now();
        recordRecentGatewayError(ctx.store, { ts, event: 'gateway.request.unhandled_error', error: errorText });
        try { process.stderr.write(`${JSON.stringify({ event: 'gateway.request.unhandled_error', error: errorText, ts })}\n`); } catch { /* ignore */ }
      });
    });
    this.server.on('upgrade', (_req: IncomingMessage, socket: Duplex) => {
      if (this.closed) {
        if (!socket.destroyed) { try { socket.destroy(); } catch { /* ignore */ } }
        return;
      }
      this.activeUpgradedSockets.add(socket);
      socket.once('close', () => {
        this.activeUpgradedSockets.delete(socket);
      });
    });
    this.detachNodeBridge = this.nodeBridge.attachToHttpServer(this.server);
    this.server.keepAliveTimeout = 125_000;
    this.server.headersTimeout = 130_000;
}

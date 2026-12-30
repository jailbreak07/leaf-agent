import type { AddressInfo } from 'node:net';
import { sanitizeChannelError } from '../builtin-channels.ts';
import { DEFAULT_GATEWAY_HOST } from '../config.ts';
import { formatGatewayConnectUrl } from '../../../platform/src/index.ts';
import { prewarmWorkspaceExportWorker } from '../../../store/src/index.ts';
import { readEffectiveSettings } from '../routes/context.ts';
import { warmCliCatalogs } from '../routes/onboarding-cli-models.ts';
import { registerNodeDispatchMetricsProvider } from '../routes/agents-and-ops.ts';
import { prewarmResourcesCpuSnapshot } from '../routes/resources.ts';
import { publishLiveEvent } from '../routes/sync-and-sse.ts';

export function createAdapterContext(this: any, ): any {
    return {
      connectorScope: this.connectorScope,
      workspaceBudgetBlock: this.adapters.workspaceBudgetBlock,
      onInbound: (msg: any) => this.adapters.dispatchInbound(msg),
      resolveRoute: async (msg: any) => ({
        targetActorId: msg.routeHint?.targetActorId ?? 'root',
        issueId: msg.routeHint?.issueId ?? null,
        readUrgency: msg.routeHint?.readUrgency ?? 'now',
      }),
    };
  }

export async function start(this: any, ): Promise<{ host: string; port: number; url: string }> {
    if (this.listening) return this.address();
    await this.channelManager.initializeStartupChannels();
    const adapterCtx = this.createAdapterContext();
    for (const adapter of this.adapters.list()) {
      try { await adapter.start(adapterCtx); }
      catch (err) {
        process.stderr.write(`${JSON.stringify({ event: 'gateway.adapter.start_failed', channel: adapter.channel, error: sanitizeChannelError(err), ts: Date.now() })}\n`);
      }
    }
    const hasLiveWakeup = typeof this.bridge.subscribeLive === 'function';
    if (hasLiveWakeup) {
      this.outbound.setLiveWakeupActive(true);
      for (const adapter of this.adapters.list()) {
        adapter.setLiveWakeupActive?.(true);
      }
    }
    this.outbound.start();
    this.nodeTurnRuntime.start();
    if (!this.unsubscribeLive && hasLiveWakeup) {
      this.unsubscribeLive = this.bridge.subscribeLive((event: any) => {
        publishLiveEvent(this.store, event);
        this.nodeTurnRuntime.onKernelLiveEvent(event);
        if (event.kind !== 'token' && event.kind !== 'thinking' && event.kind !== 'tool_stdout') {
          this.outbound.wake();
          for (const adapter of this.adapters.list()) {
            adapter.wakeSync?.();
          }
        }
      });
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => { this.server.off('listening', onListening); reject(err); };
      const onListening = () => { this.server.off('error', onError); this.listening = true; resolve(); };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      const listenHost = this.config.host.trim() || DEFAULT_GATEWAY_HOST;
      this.server.listen(this.config.port, listenHost);
    });
    this.eventLoopDelay.start();
    await prewarmResourcesCpuSnapshot(this.store);
    this.startCliCatalogWarmup();
    // Ensure the first large export starts with a loaded worker while keeping
    // the worker lifetime bounded when a Gateway instance is never started.
    await prewarmWorkspaceExportWorker();
    return this.address();
  }

export function startCliCatalogWarmup(this: any, ): void {
    const cfg = this.warmCliCatalogsConfig;
    if (!cfg || this.closed || this.warmAbortController) return;
    const controller = new AbortController();
    this.warmAbortController = controller;
    const runWarm = (): void => {
      if (this.closed || controller.signal.aborted || this.warmInFlight) return;
      this.warmInFlight = true;
      const settings = readEffectiveSettings({
        store: this.store,
        settingsStore: this.settingsStore,
        settingsOverlay: this.settingsOverlay,
      });
      void warmCliCatalogs({
        env: this.env,
        settings,
        probeCliModels: this.probeCliModels,
        signal: controller.signal,
      }).catch(() => {
        // Best-effort background CLI catalog warmup/renewal; never crash Gateway.
      }).finally(() => {
        this.warmInFlight = false;
      });
    };
    if (cfg.initialDelayMs !== null) {
      const delayMs = Math.max(0, Math.floor(cfg.initialDelayMs));
      const scheduleInitial = () => {
        if (this.closed || controller.signal.aborted) return;
        if (delayMs === 0) {
          runWarm();
          return;
        }
        this.warmInitialTimer = setTimeout(() => {
          this.warmInitialTimer = null;
          runWarm();
        }, delayMs);
        this.warmInitialTimer.unref?.();
      };
      if (this.cliEnvironmentReady) {
        void this.cliEnvironmentReady.then(scheduleInitial, scheduleInitial);
      } else {
        scheduleInitial();
      }
    }
    if (cfg.refreshIntervalMs > 0) {
      this.warmRefreshTimer = setInterval(runWarm, Math.max(1_000, Math.floor(cfg.refreshIntervalMs)));
      this.warmRefreshTimer.unref?.();
    }
  }

export function stopCliCatalogWarmup(this: any, ): void {
    if (this.warmInitialTimer) {
      clearTimeout(this.warmInitialTimer);
      this.warmInitialTimer = null;
    }
    if (this.warmRefreshTimer) {
      clearInterval(this.warmRefreshTimer);
      this.warmRefreshTimer = null;
    }
    if (this.warmAbortController) {
      this.warmAbortController.abort();
      this.warmAbortController = null;
    }
  }

export function getNodeTurnResult(this: any, turnId: string): any {
    return this.nodeTurnRuntime.getTurnResult(turnId);
  }

export function listNodeTurnResults(this: any, opts?: { actorId?: string; limit?: number }): any {
    return this.nodeTurnRuntime.listTurnResults(opts);
  }

export function address(this: any, ): any {
    const addr = this.server.address() as AddressInfo | null;
    const host = addr?.address ?? (this.config.host.trim() || DEFAULT_GATEWAY_HOST);
    const port = addr?.port ?? this.config.port;
    return { host, port, url: formatGatewayConnectUrl(host, port) };
  }

export async function close(this: any, opts?: { drainTimeoutMs?: number }): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    const drainTimeoutMs =
      typeof opts?.drainTimeoutMs === 'number' && Number.isFinite(opts.drainTimeoutMs) && opts.drainTimeoutMs >= 0
        ? Math.floor(opts.drainTimeoutMs)
        : this.shutdownDrainTimeoutMs;
    this.closePromise = (async () => {
      this.stopCliCatalogWarmup();
      this.eventLoopDelay.stop();
      for (const closeSse of [...this.activeSseCloseFns]) closeSse();
      this.activeSseCloseFns.clear();
      registerNodeDispatchMetricsProvider(this.store, null);
      if (this.unsubscribeLive) {
        this.unsubscribeLive();
        this.unsubscribeLive = null;
        this.outbound.setLiveWakeupActive(false);
        for (const adapter of this.adapters.list()) {
          adapter.setLiveWakeupActive?.(false);
        }
      }

      // Stop accepting new HTTP connections immediately while keeping store/bridge/plugins alive
      // so in-flight HTTP requests (e.g. POST /api/say) finish cleanly within the drain window.
      let serverClosePromise: Promise<void> | null = null;
      let serverClosed = false;
      const drainStartedAt = Date.now();
      if (this.listening) {
        this.listening = false;
        serverClosePromise = new Promise<void>((resolve) => {
          this.server.close(() => {
            serverClosed = true;
            resolve();
          });
        });
        this.server.closeIdleConnections?.();
      }

      // Stop dispatching new node turns and close owned WS sessions before awaiting HTTP drain
      // so upgraded /ws/node sockets do not stall server.close(). Defer closing nodeBridge
      // (and its owned UDS RPC client) until after HTTP drain finishes so in-flight node HTTP
      // requests (e.g. /api/node/cas/* LeafSig auth) still succeed during drain.
      await this.nodeTurnRuntime.stop();
      this.detachNodeBridge();
      if (this.ownsNodeBridge) await this.nodeBridge.wssServer?.close();
      for (const closeSse of [...this.activeSseCloseFns]) closeSse();
      this.activeSseCloseFns.clear();

      if (serverClosePromise && !serverClosed) {
        this.server.closeIdleConnections?.();
        const remainingMs = Math.max(0, drainTimeoutMs - (Date.now() - drainStartedAt));
        const forceCloseConnections = () => {
          for (const closeSse of [...this.activeSseCloseFns]) closeSse();
          this.activeSseCloseFns.clear();
          this.server.closeAllConnections?.();
          for (const socket of [...this.activeUpgradedSockets]) {
            if (!socket.destroyed) {
              try { socket.destroy(); } catch { /* ignore */ }
            }
          }
          this.activeUpgradedSockets.clear();
        };
        const FORCE_CLOSE_SETTLE_GRACE_MS = 250;
        let forceCloseTimer: ReturnType<typeof setTimeout> | null = null;
        let hardDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          await new Promise<void>((resolve) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              if (forceCloseTimer) { clearTimeout(forceCloseTimer); forceCloseTimer = null; }
              if (hardDeadlineTimer) { clearTimeout(hardDeadlineTimer); hardDeadlineTimer = null; }
              resolve();
            };
            const triggerForceClose = () => {
              if (serverClosed || done) return;
              forceCloseConnections();
              hardDeadlineTimer = setTimeout(finish, FORCE_CLOSE_SETTLE_GRACE_MS);
              hardDeadlineTimer.unref?.();
            };
            if (remainingMs === 0) {
              triggerForceClose();
            } else {
              forceCloseTimer = setTimeout(triggerForceClose, remainingMs);
              forceCloseTimer.unref?.();
            }
            void serverClosePromise!.then(finish);
          });
        } finally {
          if (forceCloseTimer) { clearTimeout(forceCloseTimer); forceCloseTimer = null; }
          if (hardDeadlineTimer) { clearTimeout(hardDeadlineTimer); hardDeadlineTimer = null; }
        }
      }

      if (this.ownsNodeBridge) await this.nodeBridge.close();
      const remainingOutboundDrainMs = Math.max(0, drainTimeoutMs - (Date.now() - drainStartedAt));
      const outboundDrainTimeoutMs =
        drainTimeoutMs === 0
          ? 0
          : Math.max(remainingOutboundDrainMs, Math.min(drainTimeoutMs, 1_000));
      await this.outbound.stop({ drainTimeoutMs: outboundDrainTimeoutMs });
      await this.adapters.stopAll();
      await this.nodeCas.flush().catch(() => {});
      this.nodeCas.close();
      this.closeTurnStorage();
      this.imStateStore.close();
      if (this.ownsBridge) await this.bridge.close();
      if (this.ownsStore) this.store.close();
    })();
    return this.closePromise;
  }

/**
 * Cold-start capability clamping, wire manifest projection, WSS client facade,
 * `envReady` cold-start hydration gate, and live runtime discovery refresh controller.
 */

import { isDeepStrictEqual } from 'node:util';
import {
  localModelCapabilities,
  mergeAdvertisedCapabilities,
  sanitizePlatformCapabilities,
  type LeafNodeClient,
} from '../../../../packages/node/src/index.ts';
import type { DesktopSidecarHostOptions } from '../sidecar-host.ts';
import { desktopDrivers, loadColdStartCapabilities } from '../node-wss-identity.ts';
import type {
  DesktopCli,
  DesktopNodeWssSupervisorOptions,
  RemoteSnapshot,
  RuntimeDiscovery,
  WireCapabilitiesPayload,
} from './types.ts';

export interface CapabilityDiscoveryControllerOptions {
  readonly opts: DesktopNodeWssSupervisorOptions;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly configPath: string;
  readonly envReadyTimeoutMs: number;
  readonly onError?: (err: unknown) => void;
  readonly onLateEnvReady: () => void;
}

export interface WssFacadeHooks {
  readonly getClient: () => LeafNodeClient | null;
  readonly getActiveTurnCount: () => number;
  readonly getPendingCompletionCount: () => number;
}

export interface RuntimeDiscoveryHooks {
  readonly getClient: () => LeafNodeClient | null;
  readonly isClosed: () => boolean;
}

export class CapabilityDiscoveryController {
  readonly #opts: DesktopNodeWssSupervisorOptions;
  readonly #env: NodeJS.ProcessEnv;
  readonly #platform: NodeJS.Platform;
  readonly #onError?: (err: unknown) => void;
  readonly #envReady?: Promise<void>;
  readonly #envReadyTimeoutMs: number;

  #cachedCapabilities: string[] | undefined;
  #cachedManifestRev: number | undefined;
  #cachedManifest: Record<string, unknown> | undefined;
  #cachedDraining = false;
  #cachedDrainReason: string | undefined;

  #envReadySettled = false;
  #envReadyTimedOut = false;
  #envHydratedPending = false;

  #discovery?: RuntimeDiscovery;
  #activateDiscovery?: (trigger?: 'connect' | 'env') => Promise<void>;

  constructor(params: CapabilityDiscoveryControllerOptions) {
    this.#opts = params.opts;
    this.#env = params.env;
    this.#platform = params.platform;
    this.#onError = params.onError;
    this.#envReadyTimeoutMs = params.envReadyTimeoutMs;

    if (params.opts.envReady) {
      this.#envReady = params.opts.envReady;
      const onEnvReadySettled = () => {
        this.#envReadySettled = true;
        if (this.#envReadyTimedOut) {
          params.onLateEnvReady();
        }
      };
      void params.opts.envReady.then(onEnvReadySettled, onEnvReadySettled);
    } else {
      this.#envReadySettled = true;
    }

    const coldCaps = loadColdStartCapabilities(
      params.configPath,
      params.opts.capabilities,
      this.#env,
      this.#onError,
    );
    this.#cachedCapabilities = coldCaps.capabilities
      ? sanitizePlatformCapabilities(coldCaps.capabilities, {
          platform: this.#platform,
          arch: process.arch,
        })
      : undefined;
    this.#cachedManifestRev = coldCaps.manifestRev;
    this.#cachedManifest = coldCaps.capabilityManifest;
  }

  get cachedCapabilities(): string[] | undefined {
    return this.#cachedCapabilities;
  }

  get cachedManifestRev(): number | undefined {
    return this.#cachedManifestRev;
  }

  get cachedManifest(): Record<string, unknown> | undefined {
    return this.#cachedManifest;
  }

  get cachedDraining(): boolean {
    return this.#cachedDraining;
  }

  get cachedDrainReason(): string | undefined {
    return this.#cachedDrainReason;
  }

  get envReady(): Promise<void> | undefined {
    return this.#envReady;
  }

  get envReadySettled(): boolean {
    return this.#envReadySettled;
  }

  get envReadyTimedOut(): boolean {
    return this.#envReadyTimedOut;
  }

  get envHydratedPending(): boolean {
    return this.#envHydratedPending;
  }

  set envHydratedPending(value: boolean) {
    this.#envHydratedPending = value;
  }

  get discovery(): RuntimeDiscovery | undefined {
    return this.#discovery;
  }

  set discovery(value: RuntimeDiscovery | undefined) {
    this.#discovery = value;
  }

  set activateDiscovery(value: ((trigger?: 'connect' | 'env') => Promise<void>) | undefined) {
    this.#activateDiscovery = value;
  }

  clearDiscovery(): void {
    this.#discovery?.close();
    this.#discovery = undefined;
    this.#activateDiscovery = undefined;
  }

  refreshOnScan(): void {
    void this.#discovery?.refresh('scan');
  }

  notifyEnvHydrated(hasClient: boolean, isClosed: boolean): Promise<void> {
    if (isClosed) return Promise.resolve();
    if (!hasClient) {
      this.#envHydratedPending = true;
      return Promise.resolve();
    }
    if (!this.#discovery) {
      if (this.#activateDiscovery) {
        return this.#activateDiscovery('env');
      }
      this.#envHydratedPending = true;
      return Promise.resolve();
    }
    this.#envHydratedPending = false;
    return this.#discovery.refresh('env');
  }

  buildWssClientFacade(hooks: WssFacadeHooks): NonNullable<DesktopSidecarHostOptions['wssClient']> {
    return {
      updateCapabilities: (update) => {
        const mergedCapabilities =
          update.capabilities !== undefined
            ? sanitizePlatformCapabilities(
                mergeAdvertisedCapabilities(update.capabilities, this.#opts.capabilities) ?? [],
                { platform: this.#platform, arch: process.arch },
              )
            : undefined;
        if (mergedCapabilities !== undefined) this.#cachedCapabilities = mergedCapabilities;
        if (update.manifestRev !== undefined) this.#cachedManifestRev = update.manifestRev;
        if (update.capabilityManifest !== undefined) {
          this.#cachedManifest = structuredClone(update.capabilityManifest);
        }
        hooks.getClient()?.updateCapabilities({
          ...this.wireCapabilities(),
          manifestRev: update.manifestRev,
        });
      },
      flushHeartbeat: (flushOpts) => {
        if (flushOpts?.status === 'draining') {
          this.#cachedDraining = true;
          this.#cachedDrainReason = flushOpts.drainReason?.trim() || this.#cachedDrainReason;
        } else if (flushOpts?.status === 'online') {
          this.#cachedDraining = false;
          this.#cachedDrainReason = undefined;
        }
        const client = hooks.getClient();
        return client ? client.flushHeartbeat(flushOpts) : Promise.resolve(false);
      },
      setDraining: (draining, reason) => {
        this.#cachedDraining = draining;
        this.#cachedDrainReason = draining ? reason?.trim() || undefined : undefined;
        hooks.getClient()?.setDraining(draining, reason);
      },
      abortActiveTurns: (reason) => {
        const client = hooks.getClient();
        return client ? client.abortActiveTurns(reason) : [];
      },
      getActiveTurnCount: () => hooks.getActiveTurnCount(),
      getPendingCompletionCount: () => hooks.getPendingCompletionCount(),
    };
  }

  // Keep the full, clamped config for recovery. Only the view sent over WSS is
  // intersected with current availability without rewriting persisted state.
  wireCapabilities(remote = this.#discovery?.snapshot): WireCapabilitiesPayload {
    const manifest = structuredClone(this.#cachedManifest);
    let caps = this.#cachedCapabilities;
    if (remote) {
      const ids = new Set(remote.drivers.map((driver) => driver.id));
      const grants = manifest?.turnCapabilities;
      if (manifest && grants && typeof grants === 'object') {
        manifest.turnCapabilities = Object.fromEntries(
          Object.entries(grants).filter(([id]) => ids.has(id)),
        );
      }
      caps = caps?.filter((cap) => {
        const [kind, id] = cap.split(':');
        return (kind !== 'cli' && kind !== 'cli-auth') || !desktopDrivers.has(id) || ids.has(id);
      });
      const tiers = manifest?.tiers as { tier1Safe?: boolean } | undefined;
      if (manifest && Array.isArray(manifest.localModels) && tiers?.tier1Safe) {
        manifest.localModels = remote.localModels;
        caps = mergeAdvertisedCapabilities(
          (caps ?? []).filter((cap) => !cap.startsWith('local-model:')),
          localModelCapabilities(remote.localModels),
        );
      }
    }
    return { capabilities: caps, capabilityManifest: manifest };
  }

  async awaitEnvReadyForInitialProbe(signal: AbortSignal, isClosed: () => boolean): Promise<void> {
    if (
      !this.#envReady ||
      this.#envReadySettled ||
      this.#envReadyTimedOut ||
      isClosed() ||
      signal.aborted
    ) {
      return;
    }
    if (this.#envReadyTimeoutMs <= 0) {
      this.#envReadyTimedOut = true;
      return;
    }
    const outcome = await new Promise<'ready' | 'timeout' | 'aborted'>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve('aborted');
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve('timeout');
      }, this.#envReadyTimeoutMs);
      timer.unref?.();
      signal.addEventListener('abort', onAbort, { once: true });
      const onSettled = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve('ready');
      };
      void this.#envReady!.then(onSettled, onSettled);
    });
    if (outcome === 'ready') {
      this.#envReadySettled = true;
    } else if (outcome === 'timeout' && !this.#envReadySettled) {
      this.#envReadyTimedOut = true;
    }
  }

  createRuntimeDiscovery(cli: DesktopCli, hooks: RuntimeDiscoveryHooks): RuntimeDiscovery {
    const controller = new AbortController();
    let snapshot: RemoteSnapshot | undefined;
    let running: Promise<void> | undefined;
    let queued = false;
    let lastProbe = -Infinity;
    let beforeConnectDepth = 0;
    let pendingConnectedFlush = false;
    let connectGeneration = 0;

    const probe = async (client: LeafNodeClient, waitEnvReady: boolean) => {
      if (waitEnvReady) {
        await this.awaitEnvReadyForInitialProbe(controller.signal, hooks.isClosed);
        if (controller.signal.aborted || hooks.isClosed() || hooks.getClient() !== client) return;
      }
      do {
        queued = false;
        lastProbe = performance.now();
        const { drivers, features, localModels } = await cli.discoverRemoteTurnCapabilities(
          desktopDrivers,
          {
            env: this.#env,
            platform: this.#platform,
            homeDir: this.#opts.homeDir,
            signal: controller.signal,
            runCommand: this.#opts.remoteTurnCommandProbe,
            fetchFn: this.#opts.remoteTurnFetch,
          },
        );
        if (controller.signal.aborted || hooks.isClosed() || hooks.getClient() !== client) return;
        // A scan, env hydration, or wake during a slow inspection can supersede its results.
        if (queued) continue;
        const next = { drivers, features, localModels };
        if (isDeepStrictEqual(snapshot, next)) return;
        client.updateCapabilities(this.wireCapabilities(next));
        snapshot = next;
        if (client.isConnected()) {
          pendingConnectedFlush = false;
          void client
            .flushHeartbeat({ immediate: true, includeManifest: true })
            .catch((err) => this.#onError?.(err));
        } else if (beforeConnectDepth === 0) {
          pendingConnectedFlush = true;
        }
      } while (queued);
    };

    const refresh: RuntimeDiscovery['refresh'] = async (trigger) => {
      const activeClient = hooks.getClient();
      if (!activeClient || hooks.isClosed() || controller.signal.aborted) return;
      if (running) {
        if (trigger !== 'background') queued = true;
        return running;
      }
      // Bound CLI launches on rapid transport retries and short heartbeat intervals.
      if (trigger === 'background' && performance.now() - lastProbe < 1_000) return;
      const waitEnvReady =
        trigger === 'connect' && !this.#envReadySettled && !this.#envReadyTimedOut;
      running = probe(activeClient, waitEnvReady)
        .catch((err) => this.#onError?.(err))
        .finally(() => {
          running = undefined;
        });
      return running;
    };

    return {
      get snapshot() {
        return snapshot;
      },
      close: () => controller.abort(),
      beforeConnect: async (attempt) => {
        const gen = ++connectGeneration;
        beforeConnectDepth += 1;
        try {
          await refresh(attempt > 1 ? 'background' : 'connect');
          if (gen === connectGeneration && beforeConnectDepth === 1 && !running) {
            pendingConnectedFlush = false;
          }
        } finally {
          beforeConnectDepth -= 1;
        }
      },
      refresh,
      flushPendingOnConnected: () => {
        if (!pendingConnectedFlush || controller.signal.aborted || hooks.isClosed()) return;
        const active = hooks.getClient();
        if (!active || !active.isConnected()) return;
        pendingConnectedFlush = false;
        void active
          .flushHeartbeat({ immediate: true, includeManifest: true })
          .catch((err) => this.#onError?.(err));
      },
    };
  }
}

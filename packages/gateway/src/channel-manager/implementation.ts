// Channel-agnostic runtime lifecycle manager for Gateway built-in & vault-configured IM channels.
// Handles startup vault/env merge, serialized hot-mount/reload/disconnect, pre-flight validation,
// secret-free status snapshots, and rollback on mount/start failure.

import path from 'node:path';
import type { ImStateStore } from '../adapters/im-state-store.ts';
import type { ImAdapter, ImAdapterContext, ImAdapterRegistry } from '../adapters/interface.ts';
import {
  listBuiltinChannelDescriptors,
  loadBuiltinChannelPlugin,
  loadConfiguredPlugins,
  sanitizeChannelError,
  type BuiltinChannelPlugin,
  type ChannelDeviceSetupPollResult,
  type ChannelDeviceSetupSession,
  type ResolvedBuiltinChannelDescriptor,
} from '../builtin-channels.ts';
import type { ChannelPairingProvider } from '../connector-layer.ts';
import {
  ChannelVaultStore,
  isValidChannelId,
  type ChannelVaultDocument,
  type ChannelVaultEntry,
} from '../channel-vault-store.ts';
import type { GatewayConfig } from '../config.ts';
import type { OutboundDispatcher } from '../outbound-dispatcher.ts';
import type { GatewayRoStore } from '../ro-store.ts';
import { beginPairing, pollPairing, commitPairing, configureChannel, disconnectChannel } from './pairing.ts';
import { initializeStartupChannels, listChannels } from './startup.ts';
import {
  assertPathInsideConnectorScope,
  resolveChannelConnectorScope,
  type ChannelConnectorScope,
} from '../connector-layer.ts';
import type {
  ChannelConfigureResult,
  ChannelStatusView,
  GatewayChannelController,
} from '../routes/channels.ts';
import { makeHttpError } from '../routes/context.ts';

export type ChannelManagerInitialPlugin =
  | BuiltinChannelPlugin<any>
  | { plugin: BuiltinChannelPlugin<any>; config?: unknown };

interface DeviceSetupRecord {
  readonly channelId: string;
  readonly plugin: BuiltinChannelPlugin<any>;
  /** Platform-neutral pairing provider, when the plugin exposes one. */
  readonly provider?: ChannelPairingProvider;
  readonly expiresAt: number;
}

const MAX_DEVICE_SETUP_SESSIONS = 64;

export interface GatewayChannelManagerOptions {
  readonly config: GatewayConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly store: GatewayRoStore;
  readonly adapters: ImAdapterRegistry;
  readonly outbound: OutboundDispatcher;
  readonly imStateStore: ImStateStore;
  readonly vaultStore: ChannelVaultStore;
  readonly initialPlugins: readonly ChannelManagerInitialPlugin[];
  readonly skipAutoDiscoverPlugins: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly isLiveWakeupActive: () => boolean;
  readonly createAdapterContext: () => ImAdapterContext;
  readonly onChannelsChanged?: () => void;
  readonly connectorScope?: ChannelConnectorScope;
}

function isSecretKeyName(key: string): boolean {
  return /(?:secret|token|password|api_?key|encrypt_?key|private_?key)/i.test(key);
}

function fallbackRedactConfig(config: Record<string, unknown> | null): {
  configured: boolean;
  fields: Record<string, unknown>;
} {
  if (!config) return { configured: false, fields: {} };
  const fields: Record<string, unknown> = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(config)) {
    if (v === undefined || v === null || v === '') continue;
    hasAny = true;
    if (isSecretKeyName(k)) {
      const cap = k.charAt(0).toUpperCase() + k.slice(1);
      fields[`has${cap}`] = true;
    } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      fields[k] = v;
    }
  }
  return { configured: hasAny, fields };
}

function hasActiveEnvTriggers(
  descriptor: ResolvedBuiltinChannelDescriptor | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!descriptor) return false;
  return descriptor.envTriggers.some((key) => Boolean(env[key]?.trim()));
}

export class GatewayChannelManager implements GatewayChannelController {
  private readonly config: GatewayConfig;
  private readonly env: NodeJS.ProcessEnv;
  private readonly store: GatewayRoStore;
  private readonly adapters: ImAdapterRegistry;
  private readonly outbound: OutboundDispatcher;
  private readonly imStateStore: ImStateStore;
  private readonly vaultStore: ChannelVaultStore;
  private readonly initialPlugins: readonly ChannelManagerInitialPlugin[];
  private readonly skipAutoDiscoverPlugins: boolean;
  private readonly fetchImpl?: typeof fetch;
  private readonly isLiveWakeupActive: () => boolean;
  private readonly createAdapterContext: () => ImAdapterContext;
  private readonly onChannelsChanged?: () => void;
  readonly connectorScope: ChannelConnectorScope;

  private readonly mountedChannels = new Set<string>();
  private readonly mountedConfigs = new Map<string, Record<string, unknown>>();
  private readonly channelSources = new Map<string, 'vault' | 'env' | 'plugin'>();
  private readonly channelLoadErrors = new Map<string, string>();
  private readonly deviceSetupSessions = new Map<string, DeviceSetupRecord>();
  private readonly initialPluginsById = new Map<string, BuiltinChannelPlugin<any>>();
  private lifecycleTail: Promise<void> = Promise.resolve();
  private initialized = false;

  constructor(opts: GatewayChannelManagerOptions) {
    this.config = opts.config;
    this.env = opts.env;
    this.store = opts.store;
    this.adapters = opts.adapters;
    this.outbound = opts.outbound;
    this.imStateStore = opts.imStateStore;
    this.vaultStore = opts.vaultStore;
    this.initialPlugins = opts.initialPlugins;
    this.skipAutoDiscoverPlugins = opts.skipAutoDiscoverPlugins;
    this.fetchImpl = opts.fetchImpl;
    this.isLiveWakeupActive = opts.isLiveWakeupActive;
    this.createAdapterContext = opts.createAdapterContext;
    this.onChannelsChanged = opts.onChannelsChanged;
    this.connectorScope = opts.connectorScope ?? resolveChannelConnectorScope(opts.config.settingsPath, opts.env);
    assertPathInsideConnectorScope(this.vaultStore.filePath, this.connectorScope, 'channel vault');
    for (const entry of opts.initialPlugins) {
      const plugin = 'manifest' in entry ? entry : entry.plugin;
      this.initialPluginsById.set(plugin.manifest.id, plugin);
    }
  }

  private async withLifecycleLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleTail;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(() => current);
    this.lifecycleTail = nextTail;
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.lifecycleTail === nextTail) {
        this.lifecycleTail = Promise.resolve();
      }
    }
  }

  private async mountPlugin(
    plugin: BuiltinChannelPlugin<any>,
    config: Record<string, unknown>,
    source: 'vault' | 'env' | 'plugin',
    throwOnError: boolean,
  ): Promise<void> {
    const pluginId = plugin.manifest.id;
    const scope = this.imStateStore.createPluginStoreScope(pluginId);
    let registeredAdapter: ImAdapter | null = null;
    try {
      await plugin.setup({
        pluginId,
        config,
        env: this.env,
        gatewayConfig: this.config,
        connectorScope: this.connectorScope,
        imStateStore: this.imStateStore,
        kv: scope.kv,
        dedup: scope.dedup,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
        log: (level, event, data) => {
          process.stderr.write(`${JSON.stringify({ level, event, pluginId, ...(data ?? {}), ts: Date.now() })}\n`);
        },
        registerChannel: (adapter) => {
          if (adapter.connectorScope) {
            if (
              adapter.connectorScope.instanceId !== this.connectorScope.instanceId ||
              path.resolve(adapter.connectorScope.dataDir) !== path.resolve(this.connectorScope.dataDir)
            ) {
              throw new Error(`Channel adapter scope does not match connector instance: ${pluginId}`);
            }
          } else {
            adapter.connectorScope = this.connectorScope;
          }
          adapter.attachStateStore?.(this.imStateStore);
          adapter.attachSyncWatcher?.(this.store);
          this.adapters.register(adapter);
          registeredAdapter = adapter;
        },
      });
      this.mountedChannels.add(pluginId);
      if (registeredAdapter) {
        this.channelSources.set(pluginId, source);
        this.mountedConfigs.set(pluginId, { ...config });
      }
      this.channelLoadErrors.delete(pluginId);
    } catch (err) {
      if (registeredAdapter) {
        this.adapters.unregister((registeredAdapter as ImAdapter).channel);
      }
      const safeErr = sanitizeChannelError(err);
      this.channelLoadErrors.set(pluginId, safeErr);
      process.stderr.write(`${JSON.stringify({ event: 'gateway.channel.setup_failed', pluginId, error: safeErr, ts: Date.now() })}\n`);
      if (throwOnError) throw err;
    }
  }


  async initializeStartupChannels(): Promise<void> {
    return initializeStartupChannels.call(this);
  }

  private async resolvePlugin(channelId: string): Promise<{
    descriptor?: ResolvedBuiltinChannelDescriptor;
    plugin: BuiltinChannelPlugin<any>;
  } | null> {
    const builtin = await loadBuiltinChannelPlugin(channelId);
    if (builtin) return builtin;
    const explicit = this.initialPluginsById.get(channelId);
    if (explicit) return { plugin: explicit };
    return null;
  }

  private applySelfServiceDefaults(
    plugin: BuiltinChannelPlugin<any>,
    rawConfig: Record<string, unknown>,
  ): Record<string, unknown> {
    const out = { ...rawConfig };
    const defaultMode = plugin.manifest.capabilities?.defaultSelfServiceInboundMode;
    if (
      defaultMode &&
      (out.inboundMode === undefined || out.inboundMode === null || String(out.inboundMode).trim() === '')
    ) {
      out.inboundMode = defaultMode;
    }
    return out;
  }

  private mergePreservedSecrets(
    plugin: BuiltinChannelPlugin<any>,
    incoming: Record<string, unknown>,
    existingVault: ChannelVaultEntry | null,
  ): Record<string, unknown> {
    const out = { ...incoming };
    if (!existingVault || !existingVault.enabled) return out;
    const fields = plugin.manifest.configFields ?? [];
    // Only inherit stored secrets if all required non-secret fields match the existing vault record
    // (prevents silently reusing an old App Secret against a newly entered App ID).
    const identityChanged = fields.some((f) => {
      if (f.kind === 'secret' || !f.required) return false;
      const nextVal = typeof out[f.key] === 'string' ? (out[f.key] as string).trim() : out[f.key];
      const prevVal =
        typeof existingVault.config[f.key] === 'string'
          ? (existingVault.config[f.key] as string).trim()
          : existingVault.config[f.key];
      return nextVal !== undefined && nextVal !== '' && prevVal !== undefined && nextVal !== prevVal;
    });
    if (identityChanged) return out;

    for (const field of fields) {
      if (field.kind !== 'secret') continue;
      const supplied = out[field.key];
      const isEmpty = supplied === undefined || supplied === null || (typeof supplied === 'string' && supplied.trim() === '');
      if (isEmpty && existingVault.config[field.key] !== undefined && existingVault.config[field.key] !== '') {
        out[field.key] = existingVault.config[field.key];
      }
    }
    return out;
  }

  private async buildChannelStatusView(params: {
    id: string;
    descriptor?: ResolvedBuiltinChannelDescriptor;
    plugin?: BuiltinChannelPlugin<any> | null;
    vaultEntry: ChannelVaultEntry | null;
  }): Promise<ChannelStatusView> {
    const { id, descriptor, plugin, vaultEntry } = params;
    const adapter = this.adapters.get(id);
    const envConfigured = hasActiveEnvTriggers(descriptor, this.env);
    const disabledByVault = vaultEntry !== null && vaultEntry.enabled === false;
    const vaultActive = vaultEntry !== null && vaultEntry.enabled === true;

    let source: ChannelStatusView['source'] = 'none';
    const recordedSource = this.channelSources.get(id);
    if (vaultActive) source = 'vault';
    else if (recordedSource) source = recordedSource;
    else if (adapter) source = 'plugin';
    else if (envConfigured && !disabledByVault) source = 'env';

    const redacted = plugin?.redactConfig
      ? plugin.redactConfig(vaultActive ? vaultEntry.config : null, { env: this.env })
      : fallbackRedactConfig(vaultActive ? vaultEntry.config : null);

    const health = adapter?.health() ?? { channel: id, status: 'stopped' as const };
    let pairing = null;
    try {
      pairing = adapter?.getPairingState?.() ?? null;
    } catch {
      pairing = null;
    }

    const name = plugin?.manifest.name ?? descriptor?.displayName ?? adapter?.displayName ?? id;
    const displayName = plugin?.manifest.displayName ?? name;
    const version = plugin?.manifest.version ?? descriptor?.version ?? '0.0.0';

    const degradedHealthError =
      health.status === 'degraded' &&
      typeof health.detail === 'string' &&
      health.detail.trim().length > 0 &&
      !/^(?:正在连接|Connecting\s+to\b)/i.test(health.detail.trim())
        ? health.detail.trim()
        : null;

    return {
      id,
      name,
      displayName,
      version,
      ...(plugin?.manifest.description ? { description: plugin.manifest.description } : {}),
      capabilities: plugin?.manifest.capabilities ?? {
        selfServiceConfig: false,
        deviceSetup: false,
      },
      configFields: plugin?.manifest.configFields ?? [],
      source,
      enabled: Boolean(adapter) || vaultActive,
      mounted: Boolean(adapter),
      envConfigured,
      disabledByVault,
      configured: redacted.configured || Boolean(adapter),
      config: redacted.fields,
      health,
      pairing,
      updatedAt: vaultEntry && vaultEntry.updatedAt > 0 ? vaultEntry.updatedAt : null,
      lastError: this.channelLoadErrors.get(id) ?? degradedHealthError,
    };
  }


  async listChannels(): Promise<ChannelStatusView[]> {
    return listChannels.call(this);
  }

  private async stopAndUnregisterChannel(channelId: string): Promise<void> {
    const existing = this.adapters.get(channelId);
    if (existing) {
      existing.setLiveWakeupActive?.(false);
      try {
        await existing.stop();
      } catch (err) {
        process.stderr.write(`${JSON.stringify({ event: 'gateway.channel.stop_failed', channel: channelId, error: sanitizeChannelError(err), ts: Date.now() })}\n`);
      }
      this.adapters.unregister(channelId);
    }
    this.outbound.unregisterAdapter(channelId);
    this.mountedChannels.delete(channelId);
    this.mountedConfigs.delete(channelId);
  }

  async beginPairing(channelId: string): Promise<ChannelDeviceSetupSession> {
    return beginPairing.call(this, channelId);
  }

  async pollPairing(
    channelId: string,
    sessionId: string,
  ): Promise<ChannelDeviceSetupPollResult & { channel?: ChannelStatusView }> {
    return pollPairing.call(this, channelId, sessionId);
  }

  async commitPairing(
    channelId: string,
    sessionId: string,
    config: Record<string, unknown>,
  ): Promise<ChannelConfigureResult> {
    return commitPairing.call(this, channelId, sessionId, config);
  }

  async configureChannel(
    channelId: string,
    rawConfig: Record<string, unknown>,
  ): Promise<ChannelConfigureResult> {
    return configureChannel.call(this, channelId, rawConfig);
  }

  async disconnectChannel(channelId: string): Promise<ChannelStatusView> {
    return disconnectChannel.call(this, channelId);
  }
}

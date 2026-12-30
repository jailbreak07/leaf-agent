// Channel-agnostic runtime lifecycle manager for Gateway built-in & vault-configured IM channels.
// Handles startup vault/env merge, serialized hot-mount/reload/disconnect, pre-flight validation,
// secret-free status snapshots, and rollback on mount/start failure.

import path from 'node:path';
import type { ImStateStore } from './adapters/im-state-store.ts';
import type { ImAdapter, ImAdapterContext, ImAdapterRegistry } from './adapters/interface.ts';
import {
  listBuiltinChannelDescriptors,
  loadBuiltinChannelPlugin,
  loadConfiguredPlugins,
  sanitizeChannelError,
  type BuiltinChannelPlugin,
  type ChannelDeviceSetupPollResult,
  type ChannelDeviceSetupSession,
  type ResolvedBuiltinChannelDescriptor,
} from './builtin-channels.ts';
import type { ChannelPairingProvider } from './connector-layer.ts';
import {
  ChannelVaultStore,
  isValidChannelId,
  type ChannelVaultDocument,
  type ChannelVaultEntry,
} from './channel-vault-store.ts';
import type { GatewayConfig } from './config.ts';
import type { OutboundDispatcher } from './outbound-dispatcher.ts';
import type { GatewayRoStore } from './ro-store.ts';
import {
  assertPathInsideConnectorScope,
  resolveChannelConnectorScope,
  type ChannelConnectorScope,
} from './connector-layer.ts';
import type {
  ChannelConfigureResult,
  ChannelStatusView,
  GatewayChannelController,
} from './routes/channels.ts';
import { makeHttpError } from './routes/context.ts';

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
    if (this.initialized) return;
    this.initialized = true;

    // 1. Mount explicit programmatic plugins passed to GatewayServerOptions.
    for (const entry of this.initialPlugins) {
      if ('manifest' in entry) await this.mountPlugin(entry, {}, 'plugin', false);
      else await this.mountPlugin(entry.plugin, (entry.config ?? {}) as Record<string, unknown>, 'plugin', false);
    }

    // 2. Load private channel vault (<dataDir>/vault/channels.json).
    const disabledByVault = new Set<string>();
    let vaultDoc: ChannelVaultDocument = { version: 1, channels: {} };
    try {
      vaultDoc = this.vaultStore.read();
    } catch (err) {
      const safeErr = sanitizeChannelError(err);
      process.stderr.write(`${JSON.stringify({ event: 'gateway.channel.vault_read_failed', error: safeErr, ts: Date.now() })}\n`);
    }

    for (const [channelId, entry] of Object.entries(vaultDoc.channels)) {
      if (!entry.enabled) {
        disabledByVault.add(channelId);
        continue;
      }
      if (this.mountedChannels.has(channelId)) continue;
      try {
        const resolved = await this.resolvePlugin(channelId);
        if (!resolved) {
          this.channelLoadErrors.set(channelId, 'Unknown built-in channel');
          continue;
        }
        const effectiveConfig = this.applySelfServiceDefaults(resolved.plugin, entry.config);
        await this.mountPlugin(resolved.plugin, effectiveConfig, 'vault', false);
      } catch (err) {
        const safeErr = sanitizeChannelError(err);
        this.channelLoadErrors.set(channelId, safeErr);
        process.stderr.write(`${JSON.stringify({ event: 'gateway.channel.load_failed', pluginId: channelId, error: safeErr, ts: Date.now() })}\n`);
      }
    }

    // 3. Auto-discover env-triggered or plugins-config built-in channels not already mounted or explicitly disabled in vault.
    await loadConfiguredPlugins(
      {
        hasPlugin: (id) => this.mountedChannels.has(id) || disabledByVault.has(id),
        mount: (plugin, config) => this.mountPlugin(plugin, config ?? {}, 'env', false),
        recordLoadFailure: (id, err) => {
          const safeErr = sanitizeChannelError(err);
          this.channelLoadErrors.set(id, safeErr);
          process.stderr.write(`${JSON.stringify({ event: 'gateway.channel.load_failed', pluginId: id, error: safeErr, ts: Date.now() })}\n`);
        },
      },
      {
        pluginsConfigPath: this.config.pluginsConfigPath,
        env: this.env,
        searchDirs: [path.dirname(this.config.settingsPath)],
        skipAutoDiscover: this.skipAutoDiscoverPlugins,
      },
    );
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
    let vaultDoc: ChannelVaultDocument = { version: 1, channels: {} };
    let vaultReadError: string | null = null;
    try {
      vaultDoc = this.vaultStore.read();
    } catch (err) {
      vaultReadError = sanitizeChannelError(err);
    }

    const descriptors = listBuiltinChannelDescriptors((name, err) => {
      this.channelLoadErrors.set(name, sanitizeChannelError(err));
    });
    const descriptorById = new Map(descriptors.map((d) => [d.id, d]));

    const channelIds = new Set<string>();
    for (const d of descriptors) channelIds.add(d.id);
    for (const id of this.initialPluginsById.keys()) channelIds.add(id);
    for (const adapter of this.adapters.list()) channelIds.add(adapter.channel);

    const views: ChannelStatusView[] = [];
    for (const id of channelIds) {
      const descriptor = descriptorById.get(id);
      let plugin: BuiltinChannelPlugin<any> | null = this.initialPluginsById.get(id) ?? null;
      if (!plugin && descriptor) {
        try {
          const loaded = await loadBuiltinChannelPlugin(id);
          plugin = loaded?.plugin ?? null;
        } catch (err) {
          this.channelLoadErrors.set(id, sanitizeChannelError(err));
        }
      }
      if (vaultReadError && !this.channelLoadErrors.has(id)) {
        this.channelLoadErrors.set(id, vaultReadError);
      }
      views.push(
        await this.buildChannelStatusView({
          id,
          descriptor,
          plugin,
          vaultEntry: vaultDoc.channels[id] ?? null,
        }),
      );
    }
    return views;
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
    if (!isValidChannelId(channelId)) {
      throw makeHttpError(400, 'BAD_REQUEST', `Invalid channel identifier: ${channelId}`);
    }
    const resolved = await this.resolvePlugin(channelId);
    if (!resolved || (!resolved.plugin.startDeviceSetup && !resolved.plugin.pairingProvider)) {
      throw makeHttpError(400, 'PAIRING_UNAVAILABLE', `Channel "${channelId}" does not support device pairing`);
    }
    const provider = resolved.plugin.pairingProvider?.({
      env: this.env,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      scope: this.connectorScope,
    });
    let session: ChannelDeviceSetupSession;
    if (provider) {
      const providerSession = await provider.beginPairing();
      if (
        providerSession.scope.instanceId !== this.connectorScope.instanceId ||
        path.resolve(providerSession.scope.dataDir) !== path.resolve(this.connectorScope.dataDir)
      ) {
        throw makeHttpError(502, 'PAIRING_SCOPE_MISMATCH', 'Channel pairing provider returned a different connector scope');
      }
      session = {
        sessionId: providerSession.sessionId,
        verificationUri: providerSession.verificationUri ?? '',
        ...(providerSession.userCode ? { userCode: providerSession.userCode } : {}),
        expiresAt: providerSession.expiresAt,
        intervalMs: providerSession.intervalMs,
      };
    } else {
      session = await resolved.plugin.startDeviceSetup!({
        env: this.env,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
    }
    if (
      typeof session.sessionId !== 'string' ||
      !session.sessionId.trim() ||
      !Number.isFinite(session.expiresAt) ||
      session.expiresAt <= Date.now() ||
      !Number.isFinite(session.intervalMs) ||
      session.intervalMs <= 0 ||
      session.intervalMs > 60_000
    ) {
      throw makeHttpError(502, 'PAIRING_INVALID_SESSION', 'Channel pairing provider returned an invalid session');
    }
    if (typeof session.verificationUri !== 'string' || !session.verificationUri.trim()) {
      throw makeHttpError(502, 'PAIRING_INVALID_SESSION', 'Channel pairing provider returned no verification URI');
    }
    for (const [id, record] of this.deviceSetupSessions) {
      if (record.expiresAt <= Date.now()) this.deviceSetupSessions.delete(id);
    }
    if (this.deviceSetupSessions.size >= MAX_DEVICE_SETUP_SESSIONS) {
      throw makeHttpError(429, 'PAIRING_SESSION_LIMIT', 'Too many pairing sessions are active');
    }
    if (this.deviceSetupSessions.has(session.sessionId)) {
      throw makeHttpError(502, 'PAIRING_DUPLICATE_SESSION', 'Channel pairing provider returned a duplicate session');
    }
    this.deviceSetupSessions.set(session.sessionId, {
      channelId,
      plugin: resolved.plugin,
      ...(provider ? { provider } : {}),
      expiresAt: session.expiresAt,
    });
    return {
      sessionId: session.sessionId,
      verificationUri: session.verificationUri,
      ...(session.userCode ? { userCode: session.userCode } : {}),
      expiresAt: session.expiresAt,
      intervalMs: session.intervalMs,
    };
  }

  async pollPairing(
    channelId: string,
    sessionId: string,
  ): Promise<ChannelDeviceSetupPollResult & { channel?: ChannelStatusView }> {
    const record = this.deviceSetupSessions.get(sessionId);
    if (!record || record.channelId !== channelId || record.expiresAt <= Date.now()) {
      this.deviceSetupSessions.delete(sessionId);
      throw makeHttpError(410, 'PAIRING_SESSION_EXPIRED', 'Pairing session has expired');
    }
    if (!record.provider && !record.plugin.pollDeviceSetup) {
      throw makeHttpError(400, 'PAIRING_UNAVAILABLE', `Channel "${channelId}" does not support device pairing`);
    }
    let result: ChannelDeviceSetupPollResult;
    if (record.provider) {
      const providerResult = await record.provider.pollPairing(sessionId);
      if (
        providerResult.scope.instanceId !== this.connectorScope.instanceId ||
        path.resolve(providerResult.scope.dataDir) !== path.resolve(this.connectorScope.dataDir)
      ) {
        this.deviceSetupSessions.delete(sessionId);
        throw makeHttpError(502, 'PAIRING_SCOPE_MISMATCH', 'Channel pairing provider returned a different connector scope');
      }
      result = {
        status: providerResult.status === 'committed' ? 'authorized' : providerResult.status,
        ...(providerResult.config ? { config: providerResult.config } : {}),
        ...(providerResult.error ? { error: providerResult.error } : {}),
      };
    } else {
      result = await record.plugin.pollDeviceSetup!(sessionId, {
        env: this.env,
        ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
    }
    if (result.status === 'authorized' && result.config) {
      const configured = await this.configureChannel(channelId, result.config);
      if (record.provider) {
        await record.provider.commitCredentials(sessionId, result.config).catch(() => {});
      }
      this.deviceSetupSessions.delete(sessionId);
      return { status: 'authorized', channel: configured.channel };
    }
    if (result.status === 'expired' || result.status === 'denied' || result.status === 'error') {
      this.deviceSetupSessions.delete(sessionId);
    }
    return { status: result.status, ...(result.error ? { error: sanitizeChannelError(result.error) } : {}) };
  }

  async commitPairing(
    channelId: string,
    sessionId: string,
    config: Record<string, unknown>,
  ): Promise<ChannelConfigureResult> {
    const record = this.deviceSetupSessions.get(sessionId);
    if (!record || record.channelId !== channelId || record.expiresAt <= Date.now()) {
      this.deviceSetupSessions.delete(sessionId);
      throw makeHttpError(410, 'PAIRING_SESSION_EXPIRED', 'Pairing session has expired');
    }
    const result = await this.configureChannel(channelId, config);
    if (record.provider) {
      await record.provider.commitCredentials(sessionId, config).catch(() => {});
    }
    this.deviceSetupSessions.delete(sessionId);
    return result;
  }

  async configureChannel(
    channelId: string,
    rawConfig: Record<string, unknown>,
  ): Promise<ChannelConfigureResult> {
    return this.withLifecycleLock(async () => {
      if (!isValidChannelId(channelId)) {
        throw makeHttpError(400, 'BAD_REQUEST', `Invalid channel identifier: ${channelId}`);
      }
      const resolved = await this.resolvePlugin(channelId);
      if (!resolved) {
        throw makeHttpError(404, 'CHANNEL_NOT_FOUND', `Unknown channel: ${channelId}`);
      }
      const { descriptor, plugin } = resolved;
      if (plugin.manifest.capabilities?.selfServiceConfig === false) {
        throw makeHttpError(400, 'CHANNEL_NOT_CONFIGURABLE', `Channel "${channelId}" does not support self-service configuration`);
      }

      const hadVaultFile = this.vaultStore.exists();
      const previousVaultDoc = this.vaultStore.read();
      const existingVaultEntry = previousVaultDoc.channels[channelId] ?? null;
      const hadActiveAdapter = Boolean(this.adapters.get(channelId));
      const previousSource = this.channelSources.get(channelId);
      const previousMountedConfig = this.mountedConfigs.get(channelId)
        ? { ...this.mountedConfigs.get(channelId)! }
        : undefined;

      const withSecrets = this.mergePreservedSecrets(plugin, rawConfig, existingVaultEntry);
      const candidateConfig = this.applySelfServiceDefaults(plugin, withSecrets);

      // 1. Pre-flight validate BEFORE touching vault or stopping the active adapter.
      let normalizedConfig = candidateConfig;
      let validationMeta: Record<string, unknown> | undefined;
      if (typeof plugin.validateConfig === 'function') {
        const validation = await plugin.validateConfig(candidateConfig, {
          env: this.env,
          gatewayConfig: this.config,
          fetchImpl: this.fetchImpl,
        });
        if (!validation.ok) {
          throw makeHttpError(
            validation.status ?? 400,
            validation.code ?? 'CHANNEL_VALIDATION_FAILED',
            sanitizeChannelError(validation.error ?? 'Channel configuration validation failed'),
          );
        }
        if (validation.normalizedConfig) normalizedConfig = validation.normalizedConfig;
        validationMeta = validation.meta;
      }

      // 2. Persist atomically to private 0600 vault.
      const savedEntry = this.vaultStore.upsertChannel(channelId, normalizedConfig, { enabled: true });

      // 3. Stop previous adapter, mount & start new adapter, wire live wakeup + outbound wake.
      try {
        await this.stopAndUnregisterChannel(channelId);
        await this.mountPlugin(plugin, normalizedConfig, 'vault', true);
        const nextAdapter = this.adapters.get(channelId);
        if (!nextAdapter) {
          throw makeHttpError(500, 'CHANNEL_MOUNT_FAILED', `Channel "${channelId}" did not register an adapter`);
        }
        await nextAdapter.start(this.createAdapterContext());
        if (this.isLiveWakeupActive()) {
          nextAdapter.setLiveWakeupActive?.(true);
        }
        this.outbound.wake();
      } catch (err) {
        const primaryError = sanitizeChannelError(err);
        // Best-effort cleanup, vault rollback, and restoration of previously active adapter.
        await this.stopAndUnregisterChannel(channelId).catch(() => {});
        try {
          if (hadVaultFile) this.vaultStore.writeDocument(previousVaultDoc);
          else this.vaultStore.deleteChannel(channelId);
        } catch {
          // Preserve primary mount/start error.
        }
        if (hadActiveAdapter) {
          const rollbackSource = previousSource ?? (existingVaultEntry?.enabled ? 'vault' : 'plugin');
          const rollbackConfig =
            rollbackSource === 'vault' && existingVaultEntry?.enabled
              ? this.applySelfServiceDefaults(plugin, existingVaultEntry.config)
              : previousMountedConfig !== undefined
                ? previousMountedConfig
                : existingVaultEntry?.enabled
                  ? this.applySelfServiceDefaults(plugin, existingVaultEntry.config)
                  : {};
          try {
            await this.mountPlugin(plugin, rollbackConfig, rollbackSource, true);
            const restoredAdapter = this.adapters.get(channelId);
            if (!restoredAdapter) {
              throw new Error(`Rollback for channel "${channelId}" did not register an adapter`);
            }
            await restoredAdapter.start(this.createAdapterContext());
            if (this.isLiveWakeupActive()) {
              restoredAdapter.setLiveWakeupActive?.(true);
            }
            this.outbound.wake();
            this.channelSources.set(channelId, rollbackSource);
          } catch (rollbackErr) {
            await this.stopAndUnregisterChannel(channelId).catch(() => {});
            this.channelLoadErrors.set(channelId, primaryError);
            process.stderr.write(
              `${JSON.stringify({
                event: 'gateway.channel.rollback_failed',
                channel: channelId,
                error: sanitizeChannelError(rollbackErr),
                ts: Date.now(),
              })}\n`,
            );
          }
        }
        throw err;
      }

      this.channelSources.set(channelId, 'vault');
      this.channelLoadErrors.delete(channelId);
      this.onChannelsChanged?.();

      const view = await this.buildChannelStatusView({
        id: channelId,
        descriptor,
        plugin,
        vaultEntry: savedEntry,
      });
      return {
        channel: view,
        ...(validationMeta ? { meta: validationMeta } : {}),
      };
    });
  }

  async disconnectChannel(channelId: string): Promise<ChannelStatusView> {
    return this.withLifecycleLock(async () => {
      if (!isValidChannelId(channelId)) {
        throw makeHttpError(400, 'BAD_REQUEST', `Invalid channel identifier: ${channelId}`);
      }
      const resolved = await this.resolvePlugin(channelId);
      const existingAdapter = this.adapters.get(channelId);
      const existingVault = this.vaultStore.exists() ? this.vaultStore.getChannel(channelId) : null;
      if (!resolved && !existingAdapter && !existingVault) {
        throw makeHttpError(404, 'CHANNEL_NOT_FOUND', `Unknown channel: ${channelId}`);
      }

      await this.stopAndUnregisterChannel(channelId);
      this.outbound.onChannelUnregistered(channelId);

      const envConfigured = hasActiveEnvTriggers(resolved?.descriptor, this.env);
      let nextVaultEntry: ChannelVaultEntry | null = null;
      if (envConfigured) {
        nextVaultEntry = this.vaultStore.setChannelDisabled(channelId);
      } else {
        this.vaultStore.deleteChannel(channelId);
      }

      this.channelSources.delete(channelId);
      this.channelLoadErrors.delete(channelId);
      this.onChannelsChanged?.();

      return this.buildChannelStatusView({
        id: channelId,
        descriptor: resolved?.descriptor,
        plugin: resolved?.plugin ?? null,
        vaultEntry: nextVaultEntry,
      });
    });
  }
}

import path from 'node:path';
import {
  isValidChannelId,
  type ChannelVaultEntry,
} from '../channel-vault-store.ts';
import {
  sanitizeChannelError,
  type BuiltinChannelPlugin,
  type ChannelDeviceSetupPollResult,
  type ChannelDeviceSetupSession,
  type ResolvedBuiltinChannelDescriptor,
} from '../builtin-channels.ts';
import type { ChannelConfigureResult, ChannelStatusView } from '../routes/channels.ts';
import { makeHttpError } from '../routes/context.ts';

const MAX_DEVICE_SETUP_SESSIONS = 64;

function hasActiveEnvTriggers(
  descriptor: ResolvedBuiltinChannelDescriptor | undefined,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!descriptor) return false;
  return descriptor.envTriggers.some((key) => Boolean(env[key]?.trim()));
}

export async function beginPairing(this: any, channelId: string): Promise<ChannelDeviceSetupSession> {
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


export async function pollPairing(this: any, 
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


export async function commitPairing(this: any, 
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


export async function configureChannel(this: any, 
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


export async function disconnectChannel(this: any, channelId: string): Promise<ChannelStatusView> {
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


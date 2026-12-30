import path from 'node:path';
import {
  listBuiltinChannelDescriptors,
  loadBuiltinChannelPlugin,
  loadConfiguredPlugins,
  sanitizeChannelError,
  type BuiltinChannelPlugin,
} from '../builtin-channels.ts';
import type { ChannelStatusView } from '../routes/channels.ts';
import type { ChannelVaultDocument } from '../channel-vault-store.ts';

export async function initializeStartupChannels(this: any, ): Promise<void> {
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

export async function listChannels(this: any, ): Promise<ChannelStatusView[]> {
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

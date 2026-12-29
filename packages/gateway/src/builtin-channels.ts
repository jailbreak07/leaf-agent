import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveLeafRuntimeRoot } from '../../platform/src/index.ts';
import type { ImStateStore, PluginDedupStore, PluginKvStore } from './adapters/im-state-store.ts';
import type { ImAdapter } from './adapters/interface.ts';
import type { ChannelConnectorScope, ChannelPairingProvider } from './connector-layer.ts';
import type { GatewayConfig } from './config.ts';

export interface ChannelConfigFieldDescriptor {
  readonly key: string;
  readonly label: string;
  readonly kind: 'text' | 'secret' | 'select' | 'boolean' | 'url';
  readonly required?: boolean;
  readonly placeholder?: string;
  readonly options?: readonly string[];
  readonly defaultValue?: string | boolean;
}

export interface ChannelPluginCapabilities {
  readonly selfServiceConfig?: boolean;
  readonly deviceSetup?: boolean;
  readonly inboundModes?: readonly string[];
  readonly defaultSelfServiceInboundMode?: string;
}

export interface ChannelValidationContext {
  readonly env: NodeJS.ProcessEnv;
  readonly gatewayConfig: GatewayConfig;
  readonly fetchImpl?: typeof fetch;
}

export interface ChannelValidationResult {
  readonly ok: boolean;
  readonly normalizedConfig?: Record<string, unknown>;
  readonly meta?: Record<string, unknown>;
  readonly code?: string;
  readonly error?: string;
  readonly status?: number;
}

export interface ChannelRedactedConfigView {
  readonly configured: boolean;
  readonly fields: Record<string, unknown>;
}

export interface ChannelDeviceSetupSession {
  readonly sessionId: string;
  readonly verificationUri: string;
  readonly userCode?: string;
  readonly expiresAt: number;
  readonly intervalMs: number;
}

export interface ChannelDeviceSetupPollResult {
  readonly status: 'pending' | 'authorized' | 'expired' | 'denied' | 'error';
  readonly config?: Record<string, unknown>;
  readonly error?: string;
}

export interface ChannelPluginContext<TConfig = Record<string, unknown>> {
  readonly pluginId: string;
  readonly config: TConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly gatewayConfig: GatewayConfig;
  readonly connectorScope: ChannelConnectorScope;
  readonly imStateStore: ImStateStore;
  readonly kv: PluginKvStore;
  readonly dedup: PluginDedupStore;
  readonly fetchImpl?: typeof fetch;
  log(level: 'info' | 'warn' | 'error', event: string, data?: Record<string, unknown>): void;
  registerChannel(adapter: ImAdapter): void;
}

export interface BuiltinChannelPlugin<TConfig = Record<string, unknown>> {
  readonly manifest: {
    readonly id: string;
    readonly version: string;
    readonly name: string;
    readonly displayName?: string;
    readonly kind?: 'channel';
    readonly description?: string;
    readonly configFields?: readonly ChannelConfigFieldDescriptor[];
    readonly capabilities?: ChannelPluginCapabilities;
  };
  setup(ctx: ChannelPluginContext<TConfig>): void | Promise<void>;
  /**
   * Pre-flight validate & normalize candidate self-service config (e.g. verify credentials
   * against upstream API) BEFORE persisting to vault or replacing an active adapter.
   */
  validateConfig?(
    config: Record<string, unknown>,
    ctx: ChannelValidationContext,
  ): Promise<ChannelValidationResult> | ChannelValidationResult;
  /**
   * Produce a secret-free summary of a channel's effective config (from vault or env)
   * for authenticated Owner settings views.
   */
  redactConfig?(
    config: Record<string, unknown> | null,
    ctx: { readonly env: NodeJS.ProcessEnv },
  ): ChannelRedactedConfigView;
  /**
   * Optional hook to start a verified Device-Flow QR/link setup session.
   */
  startDeviceSetup?(ctx: {
    readonly env: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
  }): Promise<ChannelDeviceSetupSession>;
  pollDeviceSetup?(
    sessionId: string,
    ctx: {
      readonly env: NodeJS.ProcessEnv;
      readonly fetchImpl?: typeof fetch;
    },
  ): Promise<ChannelDeviceSetupPollResult>;
  /** Optional channel-agnostic pairing provider for QR/device flows. */
  pairingProvider?(ctx: {
    readonly env: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly scope: ChannelConnectorScope;
  }): ChannelPairingProvider;
}

export interface ResolvedBuiltinChannelDescriptor {
  readonly name: string;
  readonly id: string;
  readonly version: string;
  readonly displayName: string;
  readonly envTriggers: readonly string[];
  readonly entry: string;
  readonly paths: readonly string[];
}

export interface BuiltinChannelLoaderTarget {
  hasPlugin(id: string): boolean;
  mount(plugin: BuiltinChannelPlugin<any>, config?: Record<string, unknown>): unknown | Promise<unknown>;
  recordLoadFailure(id: string, err: unknown): void;
}

export interface PluginConfigEntry {
  module: string;
  enabled?: boolean;
  config?: Record<string, unknown>;
}

export interface InterpolateEnvVarsOptions {
  readonly allowedEnvVars?: ReadonlySet<string> | readonly string[];
  readonly allowedPrefixes?: readonly string[];
}

const PACKAGES = path.join(resolveLeafRuntimeRoot(import.meta.url, '../../..'), 'packages');
const VALID_ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLUGIN_SCOPED_ENV_RE = /^LEAF_PLUGIN_[A-Z0-9_]+$/;
const RESERVED_CORE_PREFIX_IDS = new Set([
  'AUTH', 'SESSION', 'VAULT', 'ROOT', 'EXECD', 'KERNEL', 'GATEWAY', 'NODE', 'EDITOR', 'CTX',
]);

export function sanitizeChannelError(err: unknown): string {
  return (err instanceof Error ? err.message : String(err))
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/("[^"]*(?:secret|token|password|api_?key|key)[^"]*"\s*:\s*)"(?:[^"\\]|\\.)*"/gi, '$1"[REDACTED]"')
    .replace(/(secret|token|password|api_?key|key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .slice(0, 240);
}

function isPathInsideDir(targetPath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}

// Only built-in channels declared in packages/gateway/package.json#builtinChannels may be imported.
function resolveBuiltinChannel(name: string): ResolvedBuiltinChannelDescriptor {
  const dirName = /^@leaf\/(adapter-[a-z0-9_-]+)$/.exec(name)?.[1];
  if (!dirName) throw new Error('Invalid built-in channel package');
  const dir = path.join(PACKAGES, dirName);
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Invalid built-in channel directory');
  const root = fs.realpathSync(dir);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'leaf-plugin.json'), 'utf8'));
  if (pkg.name !== name || manifest.kind !== 'channel' || typeof manifest.id !== 'string') {
    throw new Error('Invalid built-in channel manifest');
  }
  const envTriggers: string[] = Array.isArray(manifest.envTriggers)
    ? manifest.envTriggers.filter((k: unknown) =>
        typeof k === 'string' && VALID_ENV_VAR_NAME_RE.test(k))
    : [];
  const manifestEntry = typeof manifest.entry === 'string' && manifest.entry.trim()
    ? path.resolve(root, manifest.entry.trim())
    : path.join(root, 'dist', 'index.js');
  if (!isPathInsideDir(manifestEntry, root)) throw new Error('Channel entry escapes package directory');
  const preferSource = import.meta.url.endsWith('.ts');
  const rel = path.relative(root, manifestEntry).split(path.sep).join('/');
  const candidates: string[] = [];
  const push = (candidate: string): void => {
    if (isPathInsideDir(candidate, root) && !candidates.includes(candidate)) candidates.push(candidate);
  };
  if (/^dist\/.+\.(?:js|mjs)$/i.test(rel)) {
    const mappedSrc = path.join(root, 'src', rel.slice('dist/'.length).replace(/\.mjs$/i, '.mts').replace(/\.js$/i, '.ts'));
    push(preferSource ? mappedSrc : manifestEntry);
    push(preferSource ? manifestEntry : mappedSrc);
  } else if (/^src\/.+\.(?:ts|mts)$/i.test(rel)) {
    const mappedDist = path.join(root, 'dist', rel.slice('src/'.length).replace(/\.mts$/i, '.mjs').replace(/\.ts$/i, '.js'));
    push(preferSource ? manifestEntry : mappedDist);
    push(preferSource ? mappedDist : manifestEntry);
  } else {
    push(manifestEntry);
  }
  const src = path.join(root, 'src', 'index.ts');
  const dist = path.join(root, 'dist', 'index.js');
  push(preferSource ? src : dist);
  push(preferSource ? dist : src);
  const entry = fs.realpathSync(candidates.find((c) => fs.existsSync(c)) ?? manifestEntry);
  if (!isPathInsideDir(entry, root)) throw new Error('Channel entry escapes package directory');
  const version = typeof manifest.version === 'string' && manifest.version.trim()
    ? manifest.version.trim()
    : typeof pkg.version === 'string' && pkg.version.trim()
      ? pkg.version.trim()
      : '0.0.0';
  const displayName = typeof manifest.displayName === 'string' && manifest.displayName.trim()
    ? manifest.displayName.trim()
    : typeof manifest.name === 'string' && manifest.name.trim()
      ? manifest.name.trim()
      : manifest.id;
  return {
    name,
    id: manifest.id as string,
    version,
    displayName,
    envTriggers,
    entry,
    paths: [...new Set([dir, src, dist, manifestEntry])],
  };
}

export function listBuiltinChannelDescriptors(
  onFailure?: (name: string, err: unknown) => void,
): ResolvedBuiltinChannelDescriptor[] {
  const gateway = JSON.parse(fs.readFileSync(path.join(PACKAGES, 'gateway', 'package.json'), 'utf8')) as {
    builtinChannels?: string[];
  };
  const declared = Array.isArray(gateway.builtinChannels) ? gateway.builtinChannels : [];
  const channels: ResolvedBuiltinChannelDescriptor[] = [];
  for (const name of declared) {
    try {
      channels.push(resolveBuiltinChannel(name));
    } catch (err) {
      onFailure?.(name, err);
    }
  }
  return channels;
}

export async function loadBuiltinChannelPlugin(
  channelId: string,
): Promise<{ descriptor: ResolvedBuiltinChannelDescriptor; plugin: BuiltinChannelPlugin } | null> {
  const normalized = channelId.trim();
  if (!normalized) return null;
  const descriptor = listBuiltinChannelDescriptors().find((c) => c.id === normalized);
  if (!descriptor) return null;
  const mod = await import(pathToFileURL(descriptor.entry).href);
  const plugin: BuiltinChannelPlugin | undefined = mod?.default;
  if (!plugin || typeof plugin !== 'object' || plugin.manifest?.id !== descriptor.id) {
    throw new Error('Channel manifest mismatch');
  }
  return { descriptor, plugin };
}

export function isAllowedPluginEnvVar(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: InterpolateEnvVarsOptions = {},
): boolean {
  if (!VALID_ENV_VAR_NAME_RE.test(name)) return false;
  if (PLUGIN_SCOPED_ENV_RE.test(name)) return true;
  if (opts.allowedEnvVars) {
    if (Array.isArray(opts.allowedEnvVars) ? opts.allowedEnvVars.includes(name) : (opts.allowedEnvVars as ReadonlySet<string>).has(name)) {
      return true;
    }
  }
  if (opts.allowedPrefixes?.some((prefix) => prefix && name.startsWith(prefix))) return true;
  const rawAllow = env.LEAF_PLUGIN_ENV_ALLOWLIST?.trim();
  if (!rawAllow) return false;
  return rawAllow.split(/[\s,]+/).some((tok) => tok === name);
}

export function interpolateEnvVars(
  value: unknown,
  env: NodeJS.ProcessEnv = process.env,
  opts: InterpolateEnvVarsOptions = {},
): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, k: string) => {
      if (!isAllowedPluginEnvVar(k, env, opts)) {
        throw new Error(
          `Channel config cannot interpolate non-allowlisted environment variable "${k}" ` +
          `(use LEAF_PLUGIN_* prefix, declared env vars, or LEAF_PLUGIN_ENV_ALLOWLIST)`,
        );
      }
      return env[k] ?? '';
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolateEnvVars(v, env, opts));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = interpolateEnvVars(v, env, opts);
    return out;
  }
  return value;
}

export function resolvePluginsConfigSource(
  explicitPath: string | null | undefined,
  env: NodeJS.ProcessEnv,
  searchDirs: readonly string[],
): { inlineJson?: string; filePath?: string } | null {
  const raw = explicitPath?.trim() || env.LEAF_PLUGINS_CONFIG?.trim();
  if (raw) return raw.startsWith('{') ? { inlineJson: raw } : { filePath: path.resolve(raw) };
  for (const dir of searchDirs) {
    const candidate = path.join(dir, 'leaf.plugins.json');
    if (fs.existsSync(candidate)) return { filePath: candidate };
  }
  return null;
}

export async function loadConfiguredPlugins(
  target: BuiltinChannelLoaderTarget,
  opts: {
    pluginsConfigPath?: string | null;
    env?: NodeJS.ProcessEnv;
    searchDirs?: readonly string[];
    skipAutoDiscover?: boolean;
  } = {},
): Promise<void> {
  const env = opts.env ?? process.env;
  const source = resolvePluginsConfigSource(opts.pluginsConfigPath, env, opts.searchDirs ?? []);
  if (!source && opts.skipAutoDiscover) return;
  const channels = listBuiltinChannelDescriptors((name, err) => {
    target.recordLoadFailure(name, err);
  });
  const baseDir = source?.filePath ? path.dirname(source.filePath) : process.cwd();
  const entries: Record<string, PluginConfigEntry> = source
    ? JSON.parse(source.inlineJson ?? fs.readFileSync(source.filePath!, 'utf8'))?.entries ?? {}
    : Object.fromEntries(channels
        .filter((c) => !target.hasPlugin(c.id) && c.envTriggers.some((key) => env[key]?.trim()))
        .map((c) => [c.id, { module: c.name }]));

  for (const [id, entry] of Object.entries(entries)) {
    if (!entry || entry.enabled === false) continue;
    try {
      const spec = entry.module.trim();
      const channel = channels.find((c) => c.name === spec || c.paths.includes(path.resolve(baseDir, spec)));
      if (!channel) throw new Error('Unknown built-in channel');
      const token = channel.id.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
      const config = interpolateEnvVars(entry.config ?? {}, env, {
        allowedEnvVars: channel.envTriggers,
        allowedPrefixes: token && !RESERVED_CORE_PREFIX_IDS.has(token) ? [`LEAF_${token}_`] : [],
      }) as Record<string, unknown>;
      const plugin: BuiltinChannelPlugin = (await import(pathToFileURL(channel.entry).href)).default;
      if (plugin.manifest.id !== channel.id) throw new Error('Channel manifest mismatch');
      await target.mount(plugin, config);
    } catch (err) {
      target.recordLoadFailure(id, err);
    }
  }
}

// Runtime hot-reload helper for Node 24 built-in `globalThis.fetch` proxy routing.
//
// Node 24's built-in `fetch` ignores `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` unless configured via
// `undici`'s global dispatcher, and even `--use-env-proxy` only snapshots env vars at process boot
// (missing variables asynchronously hydrated from login shells or Windows Registry after GUI launch).
//
// This module:
//   1. Reads `HTTP_PROXY`/`HTTPS_PROXY`/`http_proxy`/`https_proxy`/`NO_PROXY`/`no_proxy`.
//   2. Always merges loopback hosts (`127.0.0.1,localhost,::1`) into `NO_PROXY` so local Gateway,
//      Ollama, LM Studio, and loopback health probes never misroute through an external proxy.
//   3. Optionally syncs normalized proxy variables back into `process.env` (or `targetEnv`).
//   4. Dynamically imports the already-bundled `undici` package (degrading safely when unavailable)
//      and hot-swaps the global dispatcher to `EnvHttpProxyAgent` (or restores `Agent` when unset).

import type { LookupAddress } from 'node:dns';
import type { LookupFunction } from 'node:net';
import { readEnvVar } from './env-discovery/core.ts';

export const LOOPBACK_NO_PROXY_ENTRIES = ['127.0.0.1', 'localhost', '::1'] as const;

const SUPPORTED_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks:', 'socks5:']);

export interface ProxyEnvConfig {
  readonly httpProxy?: string;
  readonly httpsProxy?: string;
  readonly noProxy: string;
  readonly hasProxy: boolean;
  readonly warnings?: readonly string[];
}

export interface UndiciProxyModule {
  readonly Agent: new (opts?: Record<string, unknown>) => unknown;
  readonly EnvHttpProxyAgent: new (opts?: {
    httpProxy?: string;
    httpsProxy?: string;
    noProxy?: string;
  }) => unknown;
  readonly setGlobalDispatcher: (dispatcher: unknown) => void;
  readonly getGlobalDispatcher?: () => unknown;
}

export interface ApplyGlobalFetchProxyOptions {
  /**
   * Whether to sync normalized proxy variables back into `targetEnv` (defaults to `true`).
   * Set to `false` in isolated tests that must not mutate `process.env`.
   */
  readonly syncProcessEnv?: boolean;
  /** Target environment object to sync into when `syncProcessEnv !== false` (defaults to `process.env`). */
  readonly targetEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  /** Test seam: override dynamic `import('undici')`. */
  readonly loadUndici?: () => Promise<UndiciProxyModule | null>;
  /** Force re-applying the global dispatcher even if the proxy config fingerprint has not changed. */
  readonly force?: boolean;
  /** Optional sink for unsupported/invalid proxy scheme warnings (defaults to stderr, deduped). */
  readonly warn?: (message: string) => void;
}

export interface ApplyGlobalFetchProxyResult {
  readonly applied: boolean;
  readonly mode: 'proxy' | 'direct' | 'unchanged' | 'unavailable' | 'error';
  readonly config: ProxyEnvConfig;
  readonly error?: string;
}

type CloseableDispatcher = { close?: () => Promise<void> | void };

let activeFingerprint: string | null = null;
let activeDispatcher: CloseableDispatcher | null = null;
let activeConfig: ProxyEnvConfig | null = null;
let applyEpoch = 0;
const emittedProxyWarnings = new Set<string>();

function nonEmptyTrimmed(value: string | undefined | null): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readCaseAwareProxyEntry(
  env: Readonly<Record<string, string | undefined>>,
  lowerKey: string,
  upperKey: string,
  platform: NodeJS.Platform,
): { readonly key: string; readonly value: string } | undefined {
  // Follow undici / curl precedence: lowercase wins when both are non-empty on POSIX.
  const lower = Object.hasOwn(env, lowerKey) ? nonEmptyTrimmed(env[lowerKey]) : undefined;
  if (lower) return { key: lowerKey, value: lower };
  const upper = Object.hasOwn(env, upperKey) ? nonEmptyTrimmed(env[upperKey]) : undefined;
  if (upper) return { key: upperKey, value: upper };
  if (platform === 'win32') {
    const val = nonEmptyTrimmed(readEnvVar(env, upperKey, 'win32'));
    if (val) {
      const matchedKey = Object.keys(env).find((k) => k.toLowerCase() === lowerKey) ?? upperKey;
      return { key: matchedKey, value: val };
    }
  }
  return undefined;
}

function describeRejectedProxyUrl(key: string, raw: string): string | undefined {
  const trimmed = nonEmptyTrimmed(raw);
  if (!trimmed) return undefined;
  const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) {
      return `Proxy variable ${key} has an empty hostname and was ignored (falling back to direct connection).`;
    }
    if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) {
      const safeEndpoint = `${parsed.protocol}//${parsed.host}`;
      if (parsed.protocol === 'socks5h:') {
        return `Proxy variable ${key} uses unsupported scheme "socks5h://" (${safeEndpoint}); use "socks5://${parsed.host}" or an "http://" / "https://" proxy instead (falling back to direct connection).`;
      }
      return `Proxy variable ${key} uses unsupported scheme "${parsed.protocol}//" (${safeEndpoint}); supported schemes are http://, https://, and socks5:// (falling back to direct connection).`;
    }
    return undefined;
  } catch {
    return `Proxy variable ${key} is not a valid proxy URL and was ignored (falling back to direct connection).`;
  }
}

/**
 * Normalizes and validates a proxy URL for `undici`'s `EnvHttpProxyAgent`.
 * Bare `host:port` values are prefixed with `http://`; malformed or unsupported schemes return `undefined`.
 */
export function normalizeProxyUrl(raw?: string | null): string | undefined {
  const trimmed = nonEmptyTrimmed(raw);
  if (!trimmed) return undefined;
  const candidate = trimmed.includes('://') ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) {
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}

function canonicalNoProxyKey(entry: string): string {
  const lower = entry.trim().toLowerCase();
  if (lower === '[::1]') return '::1';
  return lower;
}

/**
 * Merges `127.0.0.1`, `localhost`, and `::1` into a `NO_PROXY` list without duplicating entries
 * or losing existing exclusions. Port-scoped entries like `127.0.0.1:8080` do not satisfy the
 * wildcard-port loopback guarantee, so bare `127.0.0.1` is still appended.
 */
export function mergeLoopbackNoProxy(rawNoProxy?: string | null): string {
  const merged: string[] = [];
  const seen = new Set<string>();

  const pushEntry = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = canonicalNoProxyKey(trimmed);
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(trimmed);
  };

  if (typeof rawNoProxy === 'string' && rawNoProxy.trim().length > 0) {
    for (const token of rawNoProxy.split(/[,\s]+/)) {
      pushEntry(token);
    }
  }
  for (const loopback of LOOPBACK_NO_PROXY_ENTRIES) {
    pushEntry(loopback);
  }
  return merged.join(',');
}

/**
 * Reads `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` (and lowercase variants) + `NO_PROXY`/`no_proxy` from `env`
 * and computes the normalized proxy configuration with guaranteed loopback `NO_PROXY` entries.
 */
export function readProxyEnvConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): ProxyEnvConfig {
  const allEntry = readCaseAwareProxyEntry(env, 'all_proxy', 'ALL_PROXY', platform);
  const httpEntry = readCaseAwareProxyEntry(env, 'http_proxy', 'HTTP_PROXY', platform) ?? allEntry;
  const httpsEntry = readCaseAwareProxyEntry(env, 'https_proxy', 'HTTPS_PROXY', platform) ?? allEntry;

  const httpProxy = normalizeProxyUrl(httpEntry?.value);
  const httpsProxy = normalizeProxyUrl(httpsEntry?.value);

  const warnings: string[] = [];
  const pushWarning = (w: string | undefined) => {
    if (w && !warnings.includes(w)) warnings.push(w);
  };
  if (httpEntry && !httpProxy) pushWarning(describeRejectedProxyUrl(httpEntry.key, httpEntry.value));
  if (httpsEntry && !httpsProxy) pushWarning(describeRejectedProxyUrl(httpsEntry.key, httpsEntry.value));

  const noProxyParts: string[] = [];
  const lowerNo = Object.hasOwn(env, 'no_proxy') ? nonEmptyTrimmed(env.no_proxy) : undefined;
  const upperNo = Object.hasOwn(env, 'NO_PROXY') ? nonEmptyTrimmed(env.NO_PROXY) : undefined;
  if (lowerNo) noProxyParts.push(lowerNo);
  if (upperNo && upperNo !== lowerNo) noProxyParts.push(upperNo);
  if (noProxyParts.length === 0 && platform === 'win32') {
    const winNo = nonEmptyTrimmed(readEnvVar(env, 'NO_PROXY', 'win32'));
    if (winNo) noProxyParts.push(winNo);
  }

  const noProxy = mergeLoopbackNoProxy(noProxyParts.join(','));
  return {
    ...(httpProxy ? { httpProxy } : {}),
    ...(httpsProxy ? { httpsProxy } : {}),
    noProxy,
    hasProxy: Boolean(httpProxy || httpsProxy),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function deleteCaseVariants(targetEnv: NodeJS.ProcessEnv, canonicalUpper: string): void {
  const lower = canonicalUpper.toLowerCase();
  for (const key of Object.keys(targetEnv)) {
    if (key.toLowerCase() === lower) {
      delete targetEnv[key];
    }
  }
}

function setProxyVar(
  targetEnv: NodeJS.ProcessEnv,
  upperKey: 'HTTP_PROXY' | 'HTTPS_PROXY' | 'NO_PROXY',
  value: string | undefined,
  platform: NodeJS.Platform,
  clearWhenEmpty: boolean,
): void {
  const lowerKey = upperKey.toLowerCase() as 'http_proxy' | 'https_proxy' | 'no_proxy';
  if (value !== undefined) {
    if (platform === 'win32') {
      deleteCaseVariants(targetEnv, upperKey);
      targetEnv[upperKey] = value;
    } else {
      targetEnv[upperKey] = value;
      targetEnv[lowerKey] = value;
    }
    return;
  }
  if (!clearWhenEmpty) return;
  if (platform === 'win32') {
    deleteCaseVariants(targetEnv, upperKey);
  } else {
    delete targetEnv[upperKey];
    delete targetEnv[lowerKey];
  }
}

/**
 * Writes normalized proxy variables (including loopback-safe `NO_PROXY`) into `targetEnv`.
 * When `config.hasProxy` is false, leaves `targetEnv` untouched unless `clearWhenEmpty` is true.
 */
export function syncProxyEnvToTarget(
  targetEnv: NodeJS.ProcessEnv,
  config: ProxyEnvConfig,
  platform: NodeJS.Platform = process.platform,
  opts: { readonly clearWhenEmpty?: boolean } = {},
): void {
  const clearWhenEmpty = opts.clearWhenEmpty === true;
  if (!config.hasProxy) {
    if (!clearWhenEmpty) return;
    setProxyVar(targetEnv, 'HTTP_PROXY', undefined, platform, true);
    setProxyVar(targetEnv, 'HTTPS_PROXY', undefined, platform, true);
    return;
  }
  setProxyVar(targetEnv, 'HTTP_PROXY', config.httpProxy, platform, clearWhenEmpty);
  setProxyVar(targetEnv, 'HTTPS_PROXY', config.httpsProxy, platform, clearWhenEmpty);
  setProxyVar(targetEnv, 'NO_PROXY', config.noProxy, platform, false);
}

async function loadBundledUndici(): Promise<UndiciProxyModule | null> {
  try {
    const mod = (await import('undici')) as Partial<UndiciProxyModule>;
    if (
      typeof mod.setGlobalDispatcher !== 'function' ||
      typeof mod.EnvHttpProxyAgent !== 'function' ||
      typeof mod.Agent !== 'function'
    ) {
      return null;
    }
    return mod as UndiciProxyModule;
  } catch {
    return null;
  }
}

/**
 * Applies proxy settings from `env` to Node 24's built-in global `fetch` dispatcher using the
 * bundled `undici` package (`EnvHttpProxyAgent` when a proxy is configured, or plain `Agent` when
 * cleared), while guaranteeing `127.0.0.1,localhost,::1` are included in `NO_PROXY`.
 *
 * Degrades safely without throwing if `undici` cannot be resolved or dispatcher creation fails.
 */
export async function applyGlobalFetchProxyFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  opts: ApplyGlobalFetchProxyOptions = {},
): Promise<ApplyGlobalFetchProxyResult> {
  const platform = opts.platform ?? process.platform;
  const config = readProxyEnvConfig(env, platform);
  if (config.warnings && config.warnings.length > 0) {
    const warn =
      opts.warn ??
      ((message: string) => {
        process.stderr.write(`[leaf] Warning: ${message}\n`);
      });
    for (const warning of config.warnings) {
      if (opts.force || !emittedProxyWarnings.has(warning)) {
        emittedProxyWarnings.add(warning);
        warn(warning);
      }
    }
  }
  const hadActiveProxy = activeFingerprint !== null && activeFingerprint !== 'direct';

  if (opts.syncProcessEnv !== false) {
    const targetEnv = opts.targetEnv ?? process.env;
    syncProxyEnvToTarget(targetEnv, config, platform, {
      clearWhenEmpty: env !== targetEnv || hadActiveProxy,
    });
  }

  const fingerprint = config.hasProxy
    ? JSON.stringify([config.httpProxy ?? '', config.httpsProxy ?? '', config.noProxy])
    : 'direct';

  if (!opts.force) {
    if (!config.hasProxy && activeFingerprint === null) {
      return { applied: false, mode: 'unchanged', config };
    }
    if (fingerprint === activeFingerprint) {
      return { applied: false, mode: 'unchanged', config };
    }
  }

  const epoch = ++applyEpoch;
  const loader = opts.loadUndici ?? loadBundledUndici;
  let undiciMod: UndiciProxyModule | null;
  try {
    undiciMod = await loader();
  } catch {
    undiciMod = null;
  }
  if (epoch !== applyEpoch) {
    return { applied: false, mode: 'unchanged', config };
  }
  if (
    !undiciMod ||
    typeof undiciMod.setGlobalDispatcher !== 'function' ||
    typeof undiciMod.EnvHttpProxyAgent !== 'function' ||
    typeof undiciMod.Agent !== 'function'
  ) {
    return { applied: false, mode: 'unavailable', config };
  }

  try {
    // Pass explicit empty strings for unset slots so EnvHttpProxyAgent never falls back
    // to stale ambient process.env values when syncProcessEnv is disabled.
    const nextDispatcher = config.hasProxy
      ? new undiciMod.EnvHttpProxyAgent(proxyOptions(config))
      : new undiciMod.Agent();
    undiciMod.setGlobalDispatcher(nextDispatcher);
    const prev = activeDispatcher;
    activeDispatcher =
      nextDispatcher && typeof nextDispatcher === 'object'
        ? (nextDispatcher as CloseableDispatcher)
        : null;
    activeFingerprint = fingerprint;
    activeConfig = config;
    if (prev && prev !== activeDispatcher && typeof prev.close === 'function') {
      void Promise.resolve(prev.close()).catch(() => {});
    }
    return {
      applied: true,
      mode: config.hasProxy ? 'proxy' : 'direct',
      config,
    };
  } catch (err: unknown) {
    return {
      applied: false,
      mode: 'error',
      config,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function resetGlobalFetchProxyStateForTests(): void {
  activeFingerprint = null;
  activeDispatcher = null;
  activeConfig = null;
  applyEpoch = 0;
  emittedProxyWarnings.clear();
}

function proxyOptions(config: ProxyEnvConfig) {
  return { httpProxy: config.httpProxy ?? '', httpsProxy: config.httpsProxy ?? '', noProxy: config.noProxy };
}

const DEFAULT_PROXY_PORTS: Readonly<Record<string, number>> = {
  'http:': 80,
  'https:': 443,
};

interface ParsedNoProxyEntry {
  readonly hostname: string;
  readonly port: number;
  readonly wildcard: boolean;
}

function parseNoProxyEntries(noProxyValue: string): ParsedNoProxyEntry[] {
  const entries: ParsedNoProxyEntry[] = [];
  for (const rawEntry of noProxyValue.split(/[,\s]+/)) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    let hostname: string;
    let port = 0;
    const ipv6WithPort = /^\[(.+)\]:(\d+)$/.exec(entry);
    if (ipv6WithPort) {
      hostname = ipv6WithPort[1]!;
      port = Number.parseInt(ipv6WithPort[2]!, 10);
    } else {
      const unbracketed = entry.replace(/^\[(.+)\]$/, '$1');
      const colonCount = (unbracketed.match(/:/g) || []).length;
      const hostPort = colonCount === 1 ? /^(.+):(\d+)$/.exec(unbracketed) : null;
      hostname = hostPort ? hostPort[1]! : unbracketed;
      port = hostPort ? Number.parseInt(hostPort[2]!, 10) : 0;
    }
    const wildcard = entry.startsWith('*');
    entries.push({
      hostname: hostname.replace(/^\*?\./, '').replace(/^(.+)\.$/, '$1').toLowerCase(),
      port,
      wildcard,
    });
  }
  return entries;
}

function resolveEffectiveProxyConfig(
  env?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): ProxyEnvConfig {
  return env ? readProxyEnvConfig(env, platform) : (activeConfig ?? readProxyEnvConfig(process.env, platform));
}

/**
 * Returns `true` iff `undici`'s `EnvHttpProxyAgent` will route `targetUrl` through
 * a configured `HTTP_PROXY`/`HTTPS_PROXY` (respecting protocol fallback and `NO_PROXY`).
 * When `true`, the proxy resolves the destination hostname itself, so local-host DNS
 * preflight checks would only observe unreachable or poisoned local DNS.
 */
export function shouldProxyUrl(
  targetUrl: string | URL,
  env?: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const config = resolveEffectiveProxyConfig(env, platform);
  if (!config.hasProxy) return false;
  let parsed: URL;
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === 'https:') {
    if (!config.httpsProxy && !config.httpProxy) return false;
  } else if (parsed.protocol === 'http:') {
    if (!config.httpProxy) return false;
  } else {
    return false;
  }
  let hostname = parsed.hostname.replace(/^\[(.+)\]$/, '$1').toLowerCase();
  if (hostname.length > 1 && hostname.endsWith('.')) {
    hostname = hostname.slice(0, -1);
  }
  const port = Number.parseInt(parsed.port, 10) || DEFAULT_PROXY_PORTS[parsed.protocol] || 0;
  for (const entry of parseNoProxyEntries(config.noProxy)) {
    if (entry.hostname === '*') {
      if (entry.port && entry.port !== port) continue;
      return false;
    }
    if (entry.port && entry.port !== port) continue;
    if (!entry.wildcard && hostname === entry.hostname) return false;
    if (hostname.endsWith(`.${entry.hostname}`)) return false;
  }
  return true;
}

export interface DnsPin {
  readonly host: string;
  readonly addresses: readonly LookupAddress[];
}

export interface PinnedFetchOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
}

/** One dispatcher per DNS preflight, shared by all same-host retries. */
export async function createPinnedFetch(
  pin: DnsPin | undefined,
  fetchImpl: typeof fetch = globalThis.fetch,
  opts: PinnedFetchOptions = {},
): Promise<{ fetchFn: typeof fetch } & AsyncDisposable> {
  const config = resolveEffectiveProxyConfig(opts.env, opts.platform);

  // IP literals and proxy-routed probes skip DNS pinning. When using real globalThis.fetch
  // with a configured proxy, still attach an EnvHttpProxyAgent so opts.env overrides and
  // pre-initialization proxy vars are honored consistently with shouldProxyUrl().
  if (!pin) {
    if (fetchImpl === globalThis.fetch && config.hasProxy) {
      const { Dispatcher1Wrapper, EnvHttpProxyAgent } = await import('undici');
      const agent = new EnvHttpProxyAgent(proxyOptions(config));
      const dispatcher = new Dispatcher1Wrapper(agent);
      return {
        fetchFn(input, init) {
          return fetchImpl(input, { ...init, dispatcher } as RequestInit);
        },
        async [Symbol.asyncDispose]() {
          await agent.destroy();
        },
      };
    }
    return { fetchFn: fetchImpl, async [Symbol.asyncDispose]() {} };
  }

  const lookup: LookupFunction = (hostname, options, callback) => {
    const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family;
    const matches = pin.addresses.filter((record) => !family || record.family === family);
    const first = matches[0];
    queueMicrotask(() => {
      if (hostname !== pin.host || !first) {
        callback(new Error('No verified DNS address for this connection'), '');
      } else if (options.all) {
        callback(null, matches);
      } else {
        callback(null, first.address, first.family);
      }
    });
  };
  // Keep the original URL for Host, TLS SNI and certificate validation. EnvHttpProxyAgent
  // uses connect.lookup on direct (including NO_PROXY) connections only. A configured
  // proxy resolves the destination itself and must never be pinned to its address.
  const { Agent, Dispatcher1Wrapper, EnvHttpProxyAgent } = await import('undici');
  const agent = config.hasProxy
    ? new EnvHttpProxyAgent({ ...proxyOptions(config), connect: { lookup } })
    : new Agent({ connect: { lookup } });
  // Node 24's built-in fetch speaks the legacy dispatcher API.
  const dispatcher = new Dispatcher1Wrapper(agent);
  return {
    fetchFn(input, init) {
      const options = { ...init, dispatcher };
      return fetchImpl(input, options);
    },
    async [Symbol.asyncDispose]() {
      // Some probes return on HTTP status alone, leaving a response body unread.
      await agent.destroy();
    },
  };
}

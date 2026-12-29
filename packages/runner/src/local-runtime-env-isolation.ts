// Multi-runtime anti-ban isolation validator, quarantine filter, and seed/proxy normalizers
// for `local-runtime-env.ts`.

import fs from 'node:fs';
import path from 'node:path';
import { isContainedRelativePath } from '../../platform/src/index.ts';
import { normalizeProviderErrorRules, type ProviderErrorRule } from './provider-error-classifier.ts';

export interface LocalRuntimeConfig {
  id: string;
  seedHomeDir: string;
  upstreamProxyUrl?: string;
  credentialSyncPaths?: readonly string[];
  errorRules?: readonly ProviderErrorRule[];
}

export interface ParsedLocalRuntime extends LocalRuntimeConfig {
  agentType: string;
  enabled: boolean;
  maxConcurrency?: number;
  weight?: number;
  group?: string;
  /** Pool-level egress proxy isolation requirement (OAuth consumer pools default true; API Key pools false). */
  requireUniqueProxy?: boolean;
}

export interface LocalRuntimeOverrides {
  seedHomeDir?: string;
  upstreamProxyUrl?: string;
  credentialSyncPaths?: readonly string[];
  errorRules?: readonly ProviderErrorRule[];
}

export interface RuntimeIsolationQuarantine {
  readonly runtimeId: string;
  readonly reason: string;
}

export interface RuntimeIsolationWarning {
  readonly code: 'egress_proxy_shared';
  readonly runtimeIds: readonly string[];
  readonly count: number;
  readonly maxAccountsPerProxy: number;
  readonly message: string;
}

export interface QuarantineCollidingRuntimesOptions {
  readonly maxAccountsPerProxy?: number;
  readonly policyMaxAccountsPerProxy?: number;
  readonly requireUniqueProxy?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}

const VALID_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

const DEFAULT_PROXY_PORTS: Readonly<Record<string, string>> = {
  'http:': '80',
  'https:': '443',
  'socks5:': '1080',
  'socks5h:': '1080',
};

export const DEFAULT_MAX_ACCOUNTS_PER_PROXY = 2;
const DEFAULT_OAUTH_CONSUMER_POOLS = new Set<string>(['agy', 'codex', 'claude', 'devin']);

export const nonEmpty = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

export const parseStringList = (v: unknown): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
  return out.length > 0 ? out : undefined;
};

export const parseOptionalRules = (v: unknown): ProviderErrorRule[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const out = normalizeProviderErrorRules(v);
  return out.length > 0 ? out : undefined;
};

export const parsePosInt = (v: unknown): number | undefined => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  const n = Math.floor(v);
  return n >= 1 ? n : undefined;
};

export const parsePosNum = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;

const redactProxyUserinfo = (raw: string): string =>
  raw.replace(/:\/\/[^/@\s]+@/g, '://<redacted>@');

export function validateUpstreamProxyUrl(raw: unknown, ctxLabel: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new Error(`${ctxLabel}: upstreamProxyUrl must be a string`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${ctxLabel}: invalid upstreamProxyUrl ${JSON.stringify(redactProxyUserinfo(trimmed))}`);
  }
  if (!VALID_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`${ctxLabel}: unsupported proxy protocol "${parsed.protocol}" (expected http/https/socks5/socks5h)`);
  }
  if (!parsed.hostname) {
    throw new Error(`${ctxLabel}: upstreamProxyUrl missing hostname`);
  }
  return trimmed;
}

export function normalizeSeedHomeDir(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const resolved = path.resolve(trimmed);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const tail: string[] = [];
    let cur = resolved;
    while (true) {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
      try {
        return path.join(fs.realpathSync(cur), ...tail);
      } catch {
        // climb to deepest existing ancestor
      }
    }
  }
}

export function normalizeUpstreamProxyUrl(raw: string | undefined): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  const rawProto = parsed.protocol.toLowerCase();
  const proto = rawProto === 'socks5h:' ? 'socks5:' : rawProto;
  let host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === 'localhost' || host === '[::1]' || host === '::1') host = '127.0.0.1';
  const port = parsed.port || DEFAULT_PROXY_PORTS[proto] || '';
  const userPart = parsed.username ? `${decodeURIComponent(parsed.username)}@` : '';
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${proto}//${userPart}${host}${port ? `:${port}` : ''}${pathname}`;
}

function isNestedPath(a: string, b: string): boolean {
  const relAB = path.relative(a, b);
  if (relAB === '' || isContainedRelativePath(relAB)) return true;
  const relBA = path.relative(b, a);
  return relBA === '' || isContainedRelativePath(relBA);
}

/** Resolves whether a pool requires anti-ban unique proxy/seed isolation (OAuth consumer pools: true, API Key pools: false). */
export function resolvePoolRequireUniqueProxy(
  rawCli: string,
  opts?: { readonly requireUniqueProxy?: unknown; readonly authType?: unknown },
): boolean {
  if (typeof opts?.requireUniqueProxy === 'boolean') return opts.requireUniqueProxy;
  if (typeof opts?.authType === 'string') {
    const auth = opts.authType.trim().toLowerCase();
    if (auth === 'api_key' || auth === 'api-key' || auth === 'apikey') return false;
    if (auth === 'oauth' || auth === 'consumer_oauth' || auth === 'consumer' || auth === 'session') return true;
  }
  const cli = rawCli.trim().toLowerCase() || 'custom';
  return DEFAULT_OAUTH_CONSUMER_POOLS.has(cli);
}

function resolveEffectiveRequireUniqueProxy(
  cli: string,
  runtimes: readonly { readonly enabled?: boolean; readonly requireUniqueProxy?: boolean }[],
  explicit?: boolean,
): boolean {
  if (typeof explicit === 'boolean') return explicit;
  const enabled = runtimes.filter((r) => r.enabled !== false);
  const poolDefault = resolvePoolRequireUniqueProxy(cli);
  if (enabled.length === 0) return poolDefault;
  // Fail-closed: if any enabled slot requires unique proxy (explicit true or inherited default true),
  // enforce unique proxy isolation; only disable when all enabled slots agree on false.
  return enabled.some((r) =>
    typeof r.requireUniqueProxy === 'boolean' ? r.requireUniqueProxy : poolDefault,
  );
}

export function resolveMaxAccountsPerProxy(opts?: {
  readonly maxAccountsPerProxy?: number;
  readonly policyMaxAccountsPerProxy?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultValue?: number;
}): number {
  const clamp = (n: number): number => Math.min(64, Math.max(1, Math.floor(n)));
  if (typeof opts?.maxAccountsPerProxy === 'number' && Number.isFinite(opts.maxAccountsPerProxy)) {
    return clamp(opts.maxAccountsPerProxy);
  }
  if (typeof opts?.policyMaxAccountsPerProxy === 'number' && Number.isFinite(opts.policyMaxAccountsPerProxy)) {
    return clamp(opts.policyMaxAccountsPerProxy);
  }
  const rawEnv = (opts?.env ?? process.env).LEAF_RUNTIME_MAX_ACCOUNTS_PER_PROXY;
  if (typeof rawEnv === 'string' && /^-?\d+$/.test(rawEnv.trim())) {
    const parsed = Number.parseInt(rawEnv.trim(), 10);
    if (Number.isFinite(parsed)) return clamp(parsed);
  }
  const fallback = opts?.defaultValue;
  return typeof fallback === 'number' && Number.isFinite(fallback) ? clamp(fallback) : DEFAULT_MAX_ACCOUNTS_PER_PROXY;
}

/**
 * Hard anti-ban startup isolation validator (fail-closed):
 * - Always rejects duplicate runtime IDs and sanitized runtime ID collisions.
 * - For multi-runtime AGY (`enabled.length > 1`), strictly requires unique non-nested normalized
 *   `seedHomeDir` AND non-empty normalized `upstreamProxyUrl` with at most `maxAccountsPerProxy`
 *   (default `1` for direct strict validation) active runtimes per proxy.
 * - Single-runtime mode (`enabled.length <= 1`) skips seed/proxy collision checks.
 */
export function validateRuntimeIsolation(
  rawCli: string,
  runtimes: readonly Pick<ParsedLocalRuntime, 'id' | 'enabled' | 'seedHomeDir' | 'upstreamProxyUrl' | 'requireUniqueProxy'>[],
  opts?: { readonly maxAccountsPerProxy?: number; readonly requireUniqueProxy?: boolean },
): void {
  const cli = rawCli.trim().toLowerCase() || 'custom';
  const maxPerProxy =
    typeof opts?.maxAccountsPerProxy === 'number' && Number.isFinite(opts.maxAccountsPerProxy)
      ? Math.min(64, Math.max(1, Math.floor(opts.maxAccountsPerProxy)))
      : 1;
  const seenIds = new Set<string>();
  const seenSanitizedIds = new Map<string, string>();
  for (const rt of runtimes) {
    const id = rt.id.trim();
    if (!id) throw new Error(`Runtime entry for "${cli}" is missing a non-empty id`);
    if (seenIds.has(id)) throw new Error(`Duplicate runtime id "${id}" in "${cli}" runtime configuration`);
    seenIds.add(id);
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
    const priorSafeOwner = seenSanitizedIds.get(safeId);
    if (priorSafeOwner !== undefined) {
      throw new Error(
        `Sanitized runtime id collision in "${cli}" runtime configuration: "${priorSafeOwner}" and "${id}" both sanitize to "${safeId}"`,
      );
    }
    seenSanitizedIds.set(safeId, id);
  }

  const enabled = runtimes.filter((r) => r.enabled !== false);
  const requireUniqueProxy = resolveEffectiveRequireUniqueProxy(cli, runtimes, opts?.requireUniqueProxy);
  if (!requireUniqueProxy || enabled.length <= 1) return;

  const seenSeeds = new Map<string, string>();
  const seenProxies = new Map<string, string[]>();

  for (const rt of enabled) {
    const normSeed = normalizeSeedHomeDir(rt.seedHomeDir);
    if (!normSeed) {
      throw new Error(
        `Multi-runtime isolation error (${cli}): enabled runtime "${rt.id}" requires a non-empty seedHomeDir`,
      );
    }
    const priorSeedOwner = seenSeeds.get(normSeed);
    if (priorSeedOwner !== undefined) {
      throw new Error(
        `Multi-runtime isolation collision (${cli}): runtimes "${priorSeedOwner}" and "${rt.id}" share the same normalized seedHomeDir`,
      );
    }
    for (const [prevSeed, prevOwner] of seenSeeds.entries()) {
      if (isNestedPath(prevSeed, normSeed)) {
        throw new Error(
          `Multi-runtime isolation collision (${cli}): runtimes "${prevOwner}" and "${rt.id}" have nested normalized seedHomeDir paths`,
        );
      }
    }
    seenSeeds.set(normSeed, rt.id);

    const rawProxy = rt.upstreamProxyUrl ? validateUpstreamProxyUrl(rt.upstreamProxyUrl, `runtime "${rt.id}"`) : undefined;
    if (!rawProxy) {
      throw new Error(
        `Multi-runtime isolation error (${cli}): enabled runtime "${rt.id}" requires a non-empty upstreamProxyUrl (shared direct egress is forbidden in multi-runtime mode)`,
      );
    }
    const normProxy = normalizeUpstreamProxyUrl(rawProxy);
    const proxyOwners = seenProxies.get(normProxy) ?? [];
    if (proxyOwners.length >= maxPerProxy) {
      const ownersLabel = proxyOwners.map((owner) => `"${owner}"`).join(', ');
      throw new Error(
        maxPerProxy === 1
          ? `Multi-runtime isolation collision (${cli}): runtimes ${ownersLabel} and "${rt.id}" share the same normalized upstreamProxyUrl`
          : `Multi-runtime isolation collision (${cli}): runtimes ${ownersLabel} and "${rt.id}" share the same normalized upstreamProxyUrl (maxAccountsPerProxy=${maxPerProxy})`,
      );
    }
    proxyOwners.push(rt.id);
    seenProxies.set(normProxy, proxyOwners);
  }
}

/**
 * Fail-safe boot isolation filter (satisfies both Redline #1 never self-brick and Redline #2 strict
 * seedHomeDir isolation + bounded egress proxy sharing):
 * - Keeps the first non-colliding enabled runtime for each unique seedHomeDir and up to
 *   `maxAccountsPerProxy` (default `2`, overridable via policy/env) active runtimes per normalized
 *   upstreamProxyUrl; emits non-blocking `egress_proxy_shared` warnings for shared groups `2..N`.
 * - Quarantines only excess or misconfigured runtimes with redacted reasons (zero URLs/paths/secrets).
 * - Re-runs `validateRuntimeIsolation` on the surviving `accepted` set as a hard post-condition.
 */
export function quarantineCollidingRuntimes(
  rawCli: string,
  runtimes: readonly ParsedLocalRuntime[],
  opts?: number | QuarantineCollidingRuntimesOptions,
): {
  readonly accepted: ParsedLocalRuntime[];
  readonly quarantined: RuntimeIsolationQuarantine[];
  readonly warnings: RuntimeIsolationWarning[];
  readonly maxAccountsPerProxy: number;
} {
  const cli = rawCli.trim().toLowerCase() || 'custom';
  const threshold = resolveMaxAccountsPerProxy(typeof opts === 'number' ? { maxAccountsPerProxy: opts } : opts);
  const accepted: ParsedLocalRuntime[] = [];
  const quarantined: RuntimeIsolationQuarantine[] = [];
  const warnings: RuntimeIsolationWarning[] = [];
  const seenIds = new Set<string>();
  const seenSanitizedIds = new Map<string, string>();
  const seenSeeds = new Map<string, string>();
  const seenProxies = new Map<string, string[]>();

  const requireUniqueProxy = resolveEffectiveRequireUniqueProxy(
    cli,
    runtimes,
    typeof opts === 'object' ? opts?.requireUniqueProxy : undefined,
  );
  const enabledIsolated = requireUniqueProxy ? runtimes.filter((r) => r.enabled !== false) : [];
  const multiIsolated = enabledIsolated.length > 1;
  const anyValidProxy =
    multiIsolated &&
    enabledIsolated.some((r) => {
      if (!r.upstreamProxyUrl) return false;
      try {
        return Boolean(validateUpstreamProxyUrl(r.upstreamProxyUrl, `runtime "${r.id}"`));
      } catch {
        return false;
      }
    });

  for (const rt of runtimes) {
    const id = rt.id.trim();
    if (!id) {
      quarantined.push({ runtimeId: '(empty)', reason: 'missing non-empty runtime id' });
      continue;
    }
    if (seenIds.has(id)) {
      quarantined.push({ runtimeId: id, reason: 'duplicate runtime id' });
      continue;
    }
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
    const priorSafeOwner = seenSanitizedIds.get(safeId);
    if (priorSafeOwner !== undefined) {
      quarantined.push({
        runtimeId: id,
        reason: `sanitized runtime id collides with "${priorSafeOwner}"`,
      });
      continue;
    }
    if (!multiIsolated || rt.enabled === false) {
      seenIds.add(id);
      seenSanitizedIds.set(safeId, id);
      accepted.push(rt);
      continue;
    }

    const normSeed = normalizeSeedHomeDir(rt.seedHomeDir);
    if (!normSeed) {
      quarantined.push({ runtimeId: id, reason: 'missing non-empty seedHomeDir' });
      continue;
    }
    const priorSeedOwner = seenSeeds.get(normSeed);
    if (priorSeedOwner !== undefined) {
      quarantined.push({
        runtimeId: id,
        reason: `shares normalized seedHomeDir with "${priorSeedOwner}"`,
      });
      continue;
    }
    let nestedOwner: string | null = null;
    for (const [prevSeed, prevOwner] of seenSeeds.entries()) {
      if (isNestedPath(prevSeed, normSeed)) {
        nestedOwner = prevOwner;
        break;
      }
    }
    if (nestedOwner !== null) {
      quarantined.push({
        runtimeId: id,
        reason: `nested seedHomeDir overlaps with "${nestedOwner}"`,
      });
      continue;
    }

    let rawProxy: string | undefined;
    try {
      rawProxy = rt.upstreamProxyUrl
        ? validateUpstreamProxyUrl(rt.upstreamProxyUrl, `runtime "${id}"`)
        : undefined;
    } catch {
      quarantined.push({ runtimeId: id, reason: 'invalid upstreamProxyUrl' });
      continue;
    }

    if (anyValidProxy) {
      if (!rawProxy) {
        quarantined.push({
          runtimeId: id,
          reason: 'missing upstreamProxyUrl in multi-runtime mode',
        });
        continue;
      }
      const normProxy = normalizeUpstreamProxyUrl(rawProxy);
      const proxyOwners = seenProxies.get(normProxy) ?? [];
      if (proxyOwners.length >= threshold) {
        const ownersLabel = proxyOwners.map((owner) => `"${owner}"`).join(', ');
        quarantined.push({
          runtimeId: id,
          reason:
            threshold === 1
              ? `shares normalized upstreamProxyUrl with ${ownersLabel}`
              : `shares normalized upstreamProxyUrl with ${ownersLabel} (exceeds maxAccountsPerProxy=${threshold})`,
        });
        continue;
      }
      proxyOwners.push(id);
      seenProxies.set(normProxy, proxyOwners);
    } else if (seenSeeds.size >= 1) {
      quarantined.push({
        runtimeId: id,
        reason: 'missing upstreamProxyUrl (single-runtime fail-safe fallback)',
      });
      continue;
    }

    seenIds.add(id);
    seenSanitizedIds.set(safeId, id);
    seenSeeds.set(normSeed, id);
    accepted.push(rt);
  }

  for (const owners of seenProxies.values()) {
    if (owners.length >= 2) {
      warnings.push({
        code: 'egress_proxy_shared',
        runtimeIds: [...owners],
        count: owners.length,
        maxAccountsPerProxy: threshold,
        message: `Egress proxy shared by ${owners.length}/${threshold} active runtimes (${owners.join(', ')})`,
      });
    }
  }

  // Hard post-condition: surviving set must satisfy isolation invariant under configured threshold.
  validateRuntimeIsolation(rawCli, accepted, { maxAccountsPerProxy: threshold, requireUniqueProxy });
  return { accepted, quarantined, warnings, maxAccountsPerProxy: threshold };
}

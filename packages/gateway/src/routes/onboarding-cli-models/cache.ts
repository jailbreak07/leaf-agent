import fs from 'node:fs';
import path from 'node:path';
import {
  cliProbeProfileKey,
  computeBinaryFingerprint,
  invalidateCliProbeDiskCache,
  resolveHomeDir,
  sanitizeCliModelId,
  type CanonicalCliCatalogId,
} from '../../../../node/src/index.ts';
import type { CliAccountUsage } from '../../../../platform/src/index.ts';
import type { RouteRequest } from '../context.ts';
import { normalizeModelOptions } from './env-and-normalize.ts';
import {
  CLI_MODELS_CACHE_TTL_MS,
  SHARED_SHORT_CLI_PROBE_TTL_MS,
  type CliModelCatalogOption,
  type CliModelsProbeResult,
  type GatewayCliModelsProber,
  type SharedShortCliProbeCacheEntry,
} from './types.ts';

let cliObservationSeq = 0;

export function nextCliObservationSeq(): number {
  cliObservationSeq += 1;
  return cliObservationSeq;
}

export type RecentCliScanProbeListener = (
  store: RouteRequest['ctx']['store'],
  result: CliModelsProbeResult,
  probedAt: number,
  seq: number,
) => void;

export type InventoryLookup = (ctx: RouteRequest['ctx'], id: CanonicalCliCatalogId) =>
  'needs_sign_in' | 'not_found' | 'unsupported' | undefined;

let recentCliScanProbeListener: RecentCliScanProbeListener | null = null;
let lookupUnavailableCli: InventoryLookup | undefined;

export function registerRecentCliScanProbeListener(fn: RecentCliScanProbeListener, lookup: InventoryLookup): void {
  recentCliScanProbeListener = fn;
  lookupUnavailableCli = lookup;
}

export function getRecentCliScanProbeListener(): RecentCliScanProbeListener | null {
  return recentCliScanProbeListener;
}

export function getLookupUnavailableCli(): InventoryLookup | undefined {
  return lookupUnavailableCli;
}

export interface CacheEntry {
  readonly probedAt: number;
  readonly seq: number;
  readonly expiresAt: number;
  readonly fingerprint: string | null;
  readonly authVerifiedAt?: number;
  readonly result: CliModelsProbeResult;
}

export interface InFlightEntry {
  readonly generation: number;
  readonly promise: Promise<CliModelsProbeResult>;
  readonly controller: AbortController;
  waiters: number;
}

export const DEFAULT_CACHE_BUCKET = {};
export const MAX_CLI_MODELS_CACHE_ENTRIES = 128;
const MAX_SHARED_SHORT_CLI_PROBE_CACHE_ENTRIES = 128;
const cacheByProber = new WeakMap<object, Map<string, CacheEntry>>();
const inFlightByProber = new WeakMap<object, Map<CanonicalCliCatalogId | string, InFlightEntry>>();
const generationByProber = new WeakMap<object, Map<CanonicalCliCatalogId, number>>();

export function setBoundedExpiringCacheEntry<V extends { readonly expiresAt: number }>(
  map: Map<string, V>,
  key: string,
  value: V,
  nowMs: number,
  maxEntries: number,
): void {
  if (map.has(key)) map.delete(key);
  if (map.size >= maxEntries) {
    for (const [existingKey, existing] of map) {
      if (existing.expiresAt <= nowMs) map.delete(existingKey);
    }
    while (map.size >= maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

const sharedShortCliProbeCache = new Map<string, SharedShortCliProbeCacheEntry>();

function buildSharedShortProbeCacheKey(
  cliId: CanonicalCliCatalogId,
  fingerprint: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  return `${cliId}|${cliProbeProfileKey(env, platform)}|${fingerprint}`;
}

export function readSharedShortCliProbeCache(opts: {
  cliId: CanonicalCliCatalogId;
  binaryPath: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => number;
}): SharedShortCliProbeCacheEntry | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? Date.now;
  const fp = computeBinaryFingerprint(opts.binaryPath, { platform });
  if (!fp) return null;
  const key = buildSharedShortProbeCacheKey(opts.cliId, fp.key, env, platform);
  const entry = sharedShortCliProbeCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now()) {
    sharedShortCliProbeCache.delete(key);
    return null;
  }
  sharedShortCliProbeCache.delete(key);
  sharedShortCliProbeCache.set(key, entry);
  return entry;
}

export function writeSharedShortCliProbeCache(opts: {
  cliId: CanonicalCliCatalogId;
  binaryPath: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  authState: 'authenticated';
  catalogOrigin?: 'oar_acp' | 'cli_models_tsv';
  models: readonly CliModelCatalogOption[];
  defaultModel?: string | null;
  version?: string | null;
  subscriptionType?: string;
  subscriptionExpiresAt?: string;
  accountUsage?: CliAccountUsage;
  locator?: string | null;
  ttlMs?: number;
  now?: () => number;
}): void {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const now = opts.now ?? Date.now;
  const fp = computeBinaryFingerprint(opts.binaryPath, { platform });
  if (!fp) return;
  const models = normalizeModelOptions(opts.models, 'live');
  if (models.length === 0) return;
  const verifiedAt = now();
  const ttlMs = Math.max(1_000, Math.min(opts.ttlMs ?? SHARED_SHORT_CLI_PROBE_TTL_MS, CLI_MODELS_CACHE_TTL_MS));
  const key = buildSharedShortProbeCacheKey(opts.cliId, fp.key, env, platform);
  setBoundedExpiringCacheEntry(
    sharedShortCliProbeCache,
    key,
    {
      cliId: opts.cliId,
      fingerprint: fp.key,
      binaryPath: opts.binaryPath,
      authState: 'authenticated',
      catalogOrigin: opts.catalogOrigin ?? 'oar_acp',
      version: opts.version ?? null,
      ...(opts.subscriptionType ? { subscriptionType: opts.subscriptionType } : {}),
      ...(opts.subscriptionExpiresAt ? { subscriptionExpiresAt: opts.subscriptionExpiresAt } : {}),
      ...(opts.accountUsage ? { accountUsage: opts.accountUsage } : {}),
      ...(opts.locator !== undefined ? { locator: opts.locator } : {}),
      models,
      defaultModel: sanitizeCliModelId(opts.defaultModel) ?? models.find((m) => m.isDefault)?.id ?? null,
      verifiedAt,
      seq: nextCliObservationSeq(),
      expiresAt: verifiedAt + ttlMs,
    },
    verifiedAt,
    MAX_SHARED_SHORT_CLI_PROBE_CACHE_ENTRIES,
  );
}

export function getCacheMap(bucket: object): Map<string, CacheEntry> {
  let map = cacheByProber.get(bucket);
  if (!map) {
    map = new Map<string, CacheEntry>();
    cacheByProber.set(bucket, map);
  }
  return map;
}

export function getInFlightMap(bucket: object): Map<string, InFlightEntry> {
  let map = inFlightByProber.get(bucket);
  if (!map) {
    map = new Map<string, InFlightEntry>();
    inFlightByProber.set(bucket, map);
  }
  return map;
}

function getGenerationMap(bucket: object): Map<CanonicalCliCatalogId, number> {
  let map = generationByProber.get(bucket);
  if (!map) {
    map = new Map<CanonicalCliCatalogId, number>();
    generationByProber.set(bucket, map);
  }
  return map;
}

export function getCliGeneration(bucket: object, cliId: CanonicalCliCatalogId): number {
  return generationByProber.get(bucket)?.get(cliId) ?? 0;
}

export function bumpCliGeneration(bucket: object, cliId: CanonicalCliCatalogId): number {
  const map = getGenerationMap(bucket);
  const next = (map.get(cliId) ?? 0) + 1;
  map.set(cliId, next);
  return next;
}

export function clearCliModelsCacheForTests(prober?: GatewayCliModelsProber): void {
  const bucket: object = prober ?? DEFAULT_CACHE_BUCKET;
  cacheByProber.get(bucket)?.clear();
  inFlightByProber.get(bucket)?.clear();
  generationByProber.get(bucket)?.clear();
  if (!prober) sharedShortCliProbeCache.clear();
}

export function invalidateCliProbeCacheForCli(
  cliId: CanonicalCliCatalogId,
  opts: {
    prober?: GatewayCliModelsProber;
    cachePath?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  } = {},
): void {
  const bucket: object = opts.prober ?? DEFAULT_CACHE_BUCKET;
  bumpCliGeneration(bucket, cliId);
  const prefix = `${cliId}|`;
  for (const k of [...sharedShortCliProbeCache.keys()]) {
    if (k.startsWith(prefix)) sharedShortCliProbeCache.delete(k);
  }
  const map = cacheByProber.get(bucket);
  if (map) {
    for (const k of [...map.keys()]) {
      if (k.startsWith(prefix)) map.delete(k);
    }
  }
  const inFlight = inFlightByProber.get(bucket);
  if (inFlight) {
    for (const k of [...inFlight.keys()]) {
      if (k.startsWith(prefix)) inFlight.delete(k);
    }
  }
  invalidateCliProbeDiskCache({
    cliId,
    cachePath: opts.cachePath,
    env: opts.env,
    platform: opts.platform,
  });
}

export function awaitInFlightWithSignal(
  entry: InFlightEntry,
  signal: AbortSignal | undefined,
  onAborted: () => CliModelsProbeResult,
): Promise<CliModelsProbeResult> {
  if (!signal) return entry.promise;
  if (signal.aborted) {
    entry.waiters = Math.max(0, entry.waiters - 1);
    if (entry.waiters === 0 && !entry.controller.signal.aborted) entry.controller.abort();
    return Promise.resolve(onAborted());
  }
  return new Promise<CliModelsProbeResult>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
      if (entry.waiters === 0 && !entry.controller.signal.aborted) entry.controller.abort();
      resolve(onAborted());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.waiters = Math.max(0, entry.waiters - 1);
        reject(err);
      },
    );
  });
}

export function readRecentCliProbeSnapshot(
  ctx: RouteRequest['ctx'],
  cliId: CanonicalCliCatalogId,
): (Pick<CliModelsProbeResult, 'authState' | 'installationState' | 'binaryPath' | 'version'> & {
  readonly probedAt: number;
  readonly seq: number;
}) | null {
  const cache = getCacheMap(ctx.probeCliModels ?? DEFAULT_CACHE_BUCKET);
  const nowMs = Date.now();
  const prefix = `${cliId}|${cliProbeProfileKey(ctx.env)}|`;
  let best: CacheEntry | null = null;
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= nowMs) {
      cache.delete(key);
      continue;
    }
    if (!key.startsWith(prefix)) continue;
    if (
      !best ||
      entry.probedAt > best.probedAt ||
      (entry.probedAt === best.probedAt && (entry.seq > best.seq || (entry.seq === best.seq && entry.expiresAt > best.expiresAt)))
    ) {
      best = entry;
    }
  }
  return best
    ? {
        authState: best.result.authState,
        installationState: best.result.installationState,
        binaryPath: best.result.binaryPath,
        version: best.result.version,
        probedAt: best.probedAt,
        seq: best.seq,
      }
    : null;
}

// Use the same scoped catalog already probed by the wizard. No network
// calls, path probes, cached credentials, or periodic usage polling.
export function discoveryCliSummary(ctx: RouteRequest['ctx'], workspace: string) {
  const bucket = ctx.probeCliModels ?? DEFAULT_CACHE_BUCKET;
  const home = path.resolve(resolveHomeDir({ env: ctx.env }));
  const normalizedWorkspace = path.resolve(workspace);
  const safeReal = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const realHome = safeReal(home);
  const realWorkspace = safeReal(normalizedWorkspace);
  const scope = cliProbeProfileKey(ctx.env);
  const cache = getCacheMap(bucket);
  const nowMs = Date.now();
  const bestByCli = new Map<string, { priority: number; result: CliModelsProbeResult }>();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= nowMs) {
      cache.delete(key);
      continue;
    }
    const { result } = entry;
    const { cliId, authState, source } = result;
    if (authState !== 'authenticated' || source !== 'live') continue;
    const prefix = `${cliId}|${scope}|`;
    if (!key.startsWith(prefix)) continue;
    const entryCwd = key.slice(prefix.length);
    const entryReal = safeReal(entryCwd);
    const matchesWorkspace = entryCwd === normalizedWorkspace || entryReal === realWorkspace;
    const matchesHome = entryCwd === home || entryReal === realHome;
    if (!matchesWorkspace && !matchesHome) continue;
    const priority = matchesWorkspace ? 2 : 1;
    const prev = bestByCli.get(cliId);
    if (!prev || priority > prev.priority) {
      bestByCli.set(cliId, { priority, result });
    }
  }
  const tools = [];
  for (const { result } of bestByCli.values()) {
    const plan = result.subscriptionType;
    const expiry = result.subscriptionExpiresAt;
    tools.push({
      cliId: result.cliId,
      models: result.models.filter(m => m.source === 'live' && !m.disabledReason).slice(0, 8).map(m => sanitizeCliModelId(m.id)).filter(Boolean),
      ...(result.accountUsage && { accountUsage: result.accountUsage }),
      plan: typeof plan === 'string' && /^[a-z][a-z0-9 -]{0,23}$/i.test(plan) ? plan : null,
      subscriptionExpiresAt: typeof expiry === 'string' && Number.isFinite(Date.parse(expiry))
        ? new Date(expiry).toISOString() : null,
    });
  }
  return tools;
}

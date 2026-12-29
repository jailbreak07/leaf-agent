// Execution-side local runtime environment resolver & single-engine fatal-halt circuit breaker.
// Replaces control-plane multi-account / slot-pool RPC coupling.

import fs from 'node:fs';
import path from 'node:path';
import { classifyFailure, type HarnessFailureKind } from '../../harness/src/index.ts';
import type { InboxPostInput } from '../../kernel/src/protocol/types.ts';
import type { BoundaryClient } from './boundary-client.ts';
import { getDefaultCredentialSyncPathsForCli } from './credential-lock.ts';
import type { EngineHaltAlertEvent } from './harness-turn-helpers.ts';
import type { ProviderErrorRule } from './provider-error-classifier.ts';
import {
  DEFAULT_MAX_ACCOUNTS_PER_PROXY,
  nonEmpty,
  normalizeSeedHomeDir,
  normalizeUpstreamProxyUrl,
  parseOptionalRules,
  parsePosInt,
  parsePosNum,
  parseStringList,
  quarantineCollidingRuntimes,
  resolveMaxAccountsPerProxy,
  resolvePoolRequireUniqueProxy,
  validateRuntimeIsolation,
  validateUpstreamProxyUrl,
  type LocalRuntimeConfig,
  type LocalRuntimeOverrides,
  type ParsedLocalRuntime,
  type QuarantineCollidingRuntimesOptions,
  type RuntimeIsolationQuarantine,
  type RuntimeIsolationWarning,
} from './local-runtime-env-isolation.ts';
import { asObj, errorMessage, getErrnoCode } from './runner-primitives.ts';

export {
  DEFAULT_MAX_ACCOUNTS_PER_PROXY,
  normalizeSeedHomeDir,
  normalizeUpstreamProxyUrl,
  quarantineCollidingRuntimes,
  resolveMaxAccountsPerProxy,
  resolvePoolRequireUniqueProxy,
  validateRuntimeIsolation,
  type LocalRuntimeConfig,
  type LocalRuntimeOverrides,
  type ParsedLocalRuntime,
  type QuarantineCollidingRuntimesOptions,
  type RuntimeIsolationQuarantine,
  type RuntimeIsolationWarning,
};

/** Gateway slot identity only. A host login has no runtime config or separate seed HOME. */
export function resolveLocalRuntimeSlotId(cliFamily: string, runtimeId?: string | null): string {
  return runtimeId?.trim() || `${cliFamily}:default`;
}

const resolveDefaultedSyncPaths = (
  explicitRaw: unknown,
  fallbackSync: readonly string[] | undefined,
  cli: string,
  env: NodeJS.ProcessEnv,
): readonly string[] | undefined => {
  if (Array.isArray(explicitRaw) && explicitRaw.length === 0) {
    return undefined;
  }
  const explicit = parseStringList(explicitRaw);
  if (explicit?.length) return explicit;
  if (fallbackSync?.length) return fallbackSync;
  if (env.LEAF_CREDENTIAL_SYNC_PATHS?.trim()) return undefined;
  const cliDefaults = getDefaultCredentialSyncPathsForCli(cli);
  return cliDefaults.length > 0 ? [...cliDefaults] : undefined;
};

const buildConfig = (
  id: string,
  seedHomeDir: string,
  upstreamProxyUrl?: string,
  credentialSyncPaths?: readonly string[],
  errorRules?: readonly ProviderErrorRule[],
): LocalRuntimeConfig => ({
  id,
  seedHomeDir,
  ...(upstreamProxyUrl ? { upstreamProxyUrl } : {}),
  ...(credentialSyncPaths?.length ? { credentialSyncPaths } : {}),
  ...(errorRules?.length ? { errorRules } : {}),
});

export interface QuotaOrRateLimitCheckOptions {
  readonly rules?: readonly ProviderErrorRule[];
  readonly env?: NodeJS.ProcessEnv;
  readonly httpStatus?: number;
  readonly errorCode?: string;
  readonly failureKind?: HarnessFailureKind;
}

export function isQuotaOrRateLimitFailure(
  text: string,
  stderr: string,
  opts?: QuotaOrRateLimitCheckOptions,
): boolean {
  const combined = `${text}\n${stderr}`.trim();
  const hasStructured =
    opts?.httpStatus !== undefined || Boolean(opts?.errorCode) || Boolean(opts?.failureKind);
  if (!combined && !hasStructured) return false;
  const classified = classifyFailure({
    message: combined,
    ...(opts?.httpStatus !== undefined ? { httpStatus: opts.httpStatus } : {}),
    ...(opts?.errorCode ? { code: opts.errorCode } : {}),
    ...(opts?.rules !== undefined ? { rules: opts.rules } : {}),
    ...(opts?.env !== undefined ? { env: opts.env } : {}),
  });
  if (classified.ruleOutcome) {
    return classified.ruleOutcome === 'rate_limit';
  }
  if ((classified.kind === 'account_fatal' && classified.explicitAccountFatal) || classified.proxyError) {
    return false;
  }
  if (opts?.failureKind === 'rate_limited' || opts?.failureKind === 'quota') {
    return true;
  }
  if (classified.kind === 'account_fatal') {
    return false;
  }
  return classified.kind === 'rate_limited' || classified.kind === 'quota' || classified.httpStatus === 429;
}

/**
 * Pure execution-side local runtime env resolver (fail-closed):
 * 1) Explicit overrides (partial overrides inherit missing fields from underlying source);
 * 2) `LEAF_SLOT_POOLS_FILE` (respects `defaultGroups`; throws on unreadable/invalid JSON/all-disabled);
 * 3) `LEAF_DELEGATE_<CLI>_ACCOUNTS_JSON` (fail-closed);
 * 4) Single-runtime env vars (`LEAF_DELEGATE_<CLI>_SEED_HOME` + `LEAF_DELEGATE_<CLI>_UPSTREAM_PROXY_URL`).
 */
export function resolveLocalRuntimeEnv(
  rawCli: string,
  env: NodeJS.ProcessEnv = process.env,
  overrides?: LocalRuntimeOverrides,
): LocalRuntimeConfig | null {
  const cli = rawCli.trim().toLowerCase() || 'custom';
  const overrideRules = parseOptionalRules(overrides?.errorRules);
  const expSeed = nonEmpty(overrides?.seedHomeDir);
  const expProxy = validateUpstreamProxyUrl(overrides?.upstreamProxyUrl, 'overrides');

  const parsedAll = parseAllLocalRuntimes(cli, env, { validateIsolation: false });
  const base = parsedAll.find((entry) => entry.enabled) ?? null;

  if (expSeed || expProxy) {
    return buildConfig(
      resolveLocalRuntimeSlotId(cli, base?.id),
      expSeed ?? base?.seedHomeDir ?? '',
      expProxy ?? base?.upstreamProxyUrl,
      resolveDefaultedSyncPaths(overrides?.credentialSyncPaths, base?.credentialSyncPaths, cli, env),
      overrideRules ?? base?.errorRules,
    );
  }
  if (base) {
    return buildConfig(
      base.id,
      base.seedHomeDir,
      base.upstreamProxyUrl,
      resolveDefaultedSyncPaths(overrides?.credentialSyncPaths, base.credentialSyncPaths, cli, env),
      overrideRules ?? base.errorRules,
    );
  }
  return null;
}

function parseAllFromSlotPoolsFile(
  cli: string,
  poolsFileRaw: string,
  env: NodeJS.ProcessEnv,
): ParsedLocalRuntime[] | null {
  const resolvedFile = path.resolve(poolsFileRaw);
  let rawText: string;
  try {
    rawText = fs.readFileSync(resolvedFile, 'utf8');
  } catch (err) {
    const code = getErrnoCode(err);
    const msg = errorMessage(err);
    throw new Error(`Failed to read LEAF_SLOT_POOLS_FILE (${resolvedFile})${code ? ` [${code}]` : ''}: ${msg}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid LEAF_SLOT_POOLS_FILE (${resolvedFile}): ${errorMessage(err)}`);
  }
  const root = asObj(parsed);
  if (!root) {
    throw new Error(`Invalid LEAF_SLOT_POOLS_FILE (${resolvedFile}): root must be a JSON object`);
  }
  const poolsObj = asObj(root.pools);
  if (!poolsObj) {
    throw new Error(`Invalid LEAF_SLOT_POOLS_FILE (${resolvedFile}): missing "pools" object`);
  }
  const poolRec = poolsObj[cli];
  if (poolRec === undefined) return null;
  const p = asObj(poolRec);
  if (!p || !Array.isArray(p.slots)) {
    throw new Error(`Invalid LEAF_SLOT_POOLS_FILE (${resolvedFile}): pools.${cli}.slots must be an array`);
  }

  const poolSync = parseStringList(p.credentialSyncPaths);
  const poolRules = parseOptionalRules(p.errorRules);
  const defaultGroups = parseStringList(p.defaultGroups);
  const poolRequireUniqueProxy = resolvePoolRequireUniqueProxy(cli, {
    requireUniqueProxy: p.requireUniqueProxy,
    authType: p.authType,
  });
  const entries: ParsedLocalRuntime[] = [];
  const seenIds = new Set<string>();
  let enabledCount = 0;

  for (const rawSlot of p.slots) {
    const slot = asObj(rawSlot);
    if (!slot) continue;
    const id = nonEmpty(slot.id);
    if (!id) continue;
    if (seenIds.has(id)) {
      throw new Error(`Duplicate slot id "${id}" in LEAF_SLOT_POOLS_FILE (${resolvedFile}) pool "${cli}"`);
    }
    seenIds.add(id);
    const enabled = slot.enabled !== false;
    if (enabled) enabledCount += 1;
    const proxyUrl = enabled
      ? validateUpstreamProxyUrl(
          slot.upstreamProxyUrl,
          `LEAF_SLOT_POOLS_FILE (${resolvedFile}) pool "${cli}" slot "${id}"`,
        )
      : nonEmpty(slot.upstreamProxyUrl);
    const maxConcurrency = parsePosInt(slot.maxConcurrency);
    const weight = parsePosNum(slot.weight);
    const group = nonEmpty(slot.group) ?? 'primary';
    const syncPaths = resolveDefaultedSyncPaths(slot.credentialSyncPaths, poolSync, cli, env);
    const errRules = parseOptionalRules(slot.errorRules) ?? poolRules;
    const slotRequireUniqueProxy =
      typeof slot.requireUniqueProxy === 'boolean' ? slot.requireUniqueProxy : poolRequireUniqueProxy;
    entries.push({
      id,
      agentType: cli,
      enabled,
      seedHomeDir: nonEmpty(slot.seedHomeDir) ?? '',
      requireUniqueProxy: slotRequireUniqueProxy,
      ...(proxyUrl ? { upstreamProxyUrl: proxyUrl } : {}),
      ...(syncPaths?.length ? { credentialSyncPaths: syncPaths } : {}),
      ...(errRules?.length ? { errorRules: errRules } : {}),
      ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
      ...(weight !== undefined ? { weight } : {}),
      group,
    });
  }

  if (p.slots.length > 0 && enabledCount === 0) {
    throw new Error(`LEAF_SLOT_POOLS_FILE (${resolvedFile}) pool "${cli}" has no enabled slots`);
  }
  if (entries.length === 0) return null;

  if (defaultGroups && defaultGroups.length > 0) {
    const rank = new Map<string, number>();
    defaultGroups.forEach((g, idx) => rank.set(g, idx));
    entries.sort((a, b) => {
      const ra = rank.get(a.group ?? 'primary') ?? defaultGroups.length;
      const rb = rank.get(b.group ?? 'primary') ?? defaultGroups.length;
      return ra - rb;
    });
  }
  return entries;
}

function parseAllFromAccountsJson(
  cli: string,
  cliKey: string,
  accountsJson: string,
  env: NodeJS.ProcessEnv,
): ParsedLocalRuntime[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(accountsJson);
  } catch (err) {
    throw new Error(`Invalid LEAF_DELEGATE_${cliKey}_ACCOUNTS_JSON: ${errorMessage(err)}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`LEAF_DELEGATE_${cliKey}_ACCOUNTS_JSON must be a non-empty JSON array`);
  }
  const seenIds = new Set<string>();
  const entries: ParsedLocalRuntime[] = [];
  let enabledCount = 0;

  for (let i = 0; i < parsed.length; i += 1) {
    const rec = asObj(parsed[i]);
    if (!rec) throw new Error(`LEAF_DELEGATE_${cliKey}_ACCOUNTS_JSON[${i}] must be an object`);
    const id = nonEmpty(rec.id);
    const seedHomeDir = nonEmpty(rec.seedHomeDir);
    if (!id || !seedHomeDir) {
      throw new Error(`LEAF_DELEGATE_${cliKey}_ACCOUNTS_JSON[${i}] requires non-empty id and seedHomeDir`);
    }
    if (seenIds.has(id)) throw new Error(`Duplicate slot id "${id}" in LEAF_DELEGATE_${cliKey}_ACCOUNTS_JSON`);
    seenIds.add(id);
    const enabled = rec.enabled !== false;
    if (enabled) enabledCount += 1;
    const proxyUrl = enabled
      ? validateUpstreamProxyUrl(rec.upstreamProxyUrl, `LEAF_DELEGATE_${cliKey}_ACCOUNTS_JSON[${i}]`)
      : nonEmpty(rec.upstreamProxyUrl);
    const maxConcurrency = parsePosInt(rec.maxConcurrency);
    const weight = parsePosNum(rec.weight);
    const group = nonEmpty(rec.group);
    const syncPaths = resolveDefaultedSyncPaths(rec.credentialSyncPaths, undefined, cli, env);
    const errRules = parseOptionalRules(rec.errorRules);
    const entryRequireUniqueProxy = resolvePoolRequireUniqueProxy(cli, {
      requireUniqueProxy: rec.requireUniqueProxy,
      authType: rec.authType,
    });
    entries.push({
      id,
      agentType: cli,
      enabled,
      seedHomeDir,
      requireUniqueProxy: entryRequireUniqueProxy,
      ...(proxyUrl ? { upstreamProxyUrl: proxyUrl } : {}),
      ...(syncPaths?.length ? { credentialSyncPaths: syncPaths } : {}),
      ...(errRules?.length ? { errorRules: errRules } : {}),
      ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
      ...(weight !== undefined ? { weight } : {}),
      ...(group ? { group } : {}),
    });
  }
  if (enabledCount === 0) throw new Error(`LEAF_DELEGATE_${cliKey}_ACCOUNTS_JSON has no enabled entries`);
  return entries;
}

/**
 * Multi-runtime execution-side parser preserving exact `resolveLocalRuntimeEnv` precedence:
 * 1) `LEAF_SLOT_POOLS_FILE`
 * 2) `LEAF_DELEGATE_<CLI>_ACCOUNTS_JSON`
 * 3) Single-runtime fallback (`LEAF_DELEGATE_<CLI>_SEED_HOME` / `LEAF_DELEGATE_<CLI>_UPSTREAM_PROXY_URL`)
 *
 * Enforces hard anti-ban isolation (`validateRuntimeIsolation`) by default whenever >1 enabled AGY runtime exists.
 */
export function parseAllLocalRuntimes(
  rawCli: string,
  env: NodeJS.ProcessEnv = process.env,
  opts?: { validateIsolation?: boolean; maxAccountsPerProxy?: number; requireUniqueProxy?: boolean },
): ParsedLocalRuntime[] {
  const cli = rawCli.trim().toLowerCase() || 'custom';
  const cliKey = cli.toUpperCase().replace(/[^A-Z0-9]/g, '_');

  let entries: ParsedLocalRuntime[] | null = null;
  const poolsFileRaw = nonEmpty(env.LEAF_SLOT_POOLS_FILE);
  if (poolsFileRaw) {
    entries = parseAllFromSlotPoolsFile(cli, poolsFileRaw, env);
  }
  if (!entries) {
    const accountsJson = nonEmpty(env[`LEAF_DELEGATE_${cliKey}_ACCOUNTS_JSON`]);
    if (accountsJson) {
      entries = parseAllFromAccountsJson(cli, cliKey, accountsJson, env);
    }
  }
  if (!entries) {
    const envSeed = nonEmpty(env[`LEAF_DELEGATE_${cliKey}_SEED_HOME`]);
    const envProxy = validateUpstreamProxyUrl(
      env[`LEAF_DELEGATE_${cliKey}_UPSTREAM_PROXY_URL`],
      `LEAF_DELEGATE_${cliKey}_UPSTREAM_PROXY_URL`,
    );
    if (envSeed || envProxy) {
      const defaultSyncPaths = resolveDefaultedSyncPaths(undefined, undefined, cli, env);
      entries = [
        {
          id: resolveLocalRuntimeSlotId(cli),
          agentType: cli,
          enabled: true,
          seedHomeDir: envSeed ?? '',
          ...(envProxy ? { upstreamProxyUrl: envProxy } : {}),
          ...(defaultSyncPaths?.length ? { credentialSyncPaths: defaultSyncPaths } : {}),
        },
      ];
    }
  }

  const result = entries ?? [];
  if (opts?.validateIsolation !== false && result.length > 0) {
    validateRuntimeIsolation(cli, result, {
      maxAccountsPerProxy: opts?.maxAccountsPerProxy,
      requireUniqueProxy: opts?.requireUniqueProxy,
    });
  }
  return result;
}

/**
 * Single-engine fail-closed 403 circuit-breaker: calls `client.haltEngine(...)`,
 * cancels active sibling turns, and emits Owner + parent high-priority `engine_halt_alert` inbox messages.
 */
export async function buildFatalHaltAlerts(opts: {
  client: BoundaryClient;
  actor: { id: string; parentId: string | null };
  engine: string;
  accountFatal: { reason: string; errorCode?: string };
  onEngineHaltAlert?: (alert: EngineHaltAlertEvent) => void;
  cancelSiblings?: (siblingActorIds: string[]) => Promise<void>;
}): Promise<InboxPostInput[]> {
  const outbound: InboxPostInput[] = [];
  const alertTargets = new Set<string>(['user', ...(opts.actor.parentId ? [opts.actor.parentId] : [])]);
  const errorCode = opts.accountFatal.errorCode ?? 'ACCOUNT_FATAL_403';
  const haltReply = await opts.client.haltEngine({
    engine: opts.engine, reason: opts.accountFatal.reason, errorCode, trippedByActor: opts.actor.id,
  });
  if (opts.cancelSiblings && haltReply.siblingActorIds.length > 0) {
    await opts.cancelSiblings(haltReply.siblingActorIds);
  }
  const alertEvent: EngineHaltAlertEvent = {
    event: 'runner.engine.halted_fatal', engine: haltReply.engine, actorId: opts.actor.id,
    parentId: opts.actor.parentId, reason: opts.accountFatal.reason, errorCode,
    trippedAt: haltReply.trippedAt ?? Date.now(), siblingActorIds: haltReply.siblingActorIds,
  };
  opts.onEngineHaltAlert?.(alertEvent);
  for (const targetActorId of alertTargets) {
    const isUserTarget = targetActorId === 'user' || targetActorId === 'owner';
    outbound.push({
      targetActorId, senderId: opts.actor.id, kind: 'engine_halt_alert', readUrgency: 'now',
      payload: {
        priority: 'high', ...alertEvent,
        text: isUserTarget
          ? '模型服务触发了严重的账号权限异常，系统已立即熔断并停止重试，以保护账号安全。请检查对应账号状态或权限设置后再恢复使用。'
          : `CRITICAL: Engine ${haltReply.engine} halted_fatal (threshold=1, zero retry): ${opts.accountFatal.reason}`,
      },
    });
  }
  return outbound;
}

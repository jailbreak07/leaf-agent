// Gateway routes for sanitized runtime pool health inspection, operator auth-quarantine clearing,
// and controlled in-app slot re-authentication:
//   - GET  /api/runtime-pools
//   - POST /api/runtime-pools/:nodeId/:slotId/clear-auth
//   - POST /api/runtime-pools/:nodeId/:slotId/reauth
//   - GET  /api/runtime-pools/reauth/:jobId
//   - POST /api/runtime-pools/reauth/:jobId/cancel
//
// Security invariants:
//   - NEVER leaks tokens, API keys, emails, raw credential contents, or host seed paths.
//   - Strict :nodeId / :slotId validation (rejects traversal, control chars, prototype keys).
//   - NEVER accepts arbitrary filesystem paths or shell commands from clients; seedHomeDir is
//     resolved exclusively from server-side slot pool configuration.
//   - Fatal slot recovery removes only the validated slot's 403 sentinel while
//     holding the runtime-state lock, then clears its persisted halt fields.

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { NodeRecord } from '../../../../kernel/src/index.ts';
import {
  SAFE_LEAF_NODE_ID_RE,
  cliSlotProxyEnv,
  normalizeCliCatalogId,
  type CanonicalCliCatalogId,
} from '../../../../node/src/index.ts';
import {
  RUNTIME_LOCKS_DIR_NAME,
  RUNTIME_HALT_SENTINEL_PREFIX,
  RUNTIME_STATE_FILE_NAME,
  assertRuntimeResource,
  isWindowsNamedPipe,
  normalizeWindowsNamedPipe,
  parseCanonicalCliDriverName,
  readRuntimeStateSnapshot,
  redactSecrets,
  renameWithRetry,
  resolveDataDirFromSqliteDb,
  resolveShortPosixSocketPath,
  withFileLock,
  type ReadOnlyRuntimeEntryState,
} from '../../../../platform/src/index.ts';
import { isSecureRequest, isTrustedProxyRequest, sendError, sendJson } from '../../auth.ts';
import { isLoopbackAddress, resolveDbDir } from '../../config.ts';
import {
  admitAuth,
  admitRoute,
  readJsonBody,
  safeDecodeURIComponent,
  sendCaughtRouteError,
  type GatewaySlotReauthenticatedHook,
  type RouteContext,
  type RouteRequest,
} from '../context.ts';
import {
  handleCliActionJobRoutes,
  findActiveCliOnboardingActionJob,
  getCliOnboardingFallbackCommand,
  startCliOnboardingActionJob,
  type CliReauthMode,
  type ClientLocality,
} from '../onboarding-cli-actions.ts';
import { invalidateCliProbeCacheForCli } from '../onboarding-cli-models.ts';
import { invalidateRecentCliScan } from '../onboarding-local-tools.ts';
import { autoResumeHeldActorsBestEffort } from '../settings.ts';
import { publishSettingsUpdated } from '../sync-and-sse.ts';
import { isManagedRuntimeMode } from '../../managed-runtime.ts';

export async function loadLocalConfiguredSlots(env: NodeJS.ProcessEnv): Promise<Map<string, LocalConfiguredSlot>> {
  const slots = new Map<string, LocalConfiguredSlot>();

  const addSlot = (rawId: unknown, rawCli: string, enabled: boolean, rawSeedHome: unknown, rawProxy: unknown) => {
    const id = typeof rawId === 'string' ? validateRuntimePoolSlotId(rawId) : null;
    if (!id || slots.has(id)) return; // The pools file takes precedence over env fallbacks.
    const cli = normalizePoolCliName(rawCli);
    const seed = nonEmpty(rawSeedHome);
    slots.set(id, {
      id,
      cli,
      enabled,
      seedHomeDir: seed ? path.resolve(seed) : null,
      upstreamProxyUrl: nonEmpty(rawProxy),
    });
  };

  const poolsFile = nonEmpty(env.LEAF_SLOT_POOLS_FILE);
  if (poolsFile) {
    try {
      const parsed = asObj(JSON.parse(await fsp.readFile(path.resolve(poolsFile), 'utf8')));
      const poolsObj = parsed ? asObj(parsed.pools) : null;
      if (poolsObj) {
        for (const [cliKey, rawPool] of Object.entries(poolsObj)) {
          const poolObj = asObj(rawPool);
          if (!poolObj || !Array.isArray(poolObj.slots)) continue;
          for (const rawSlot of poolObj.slots) {
            const slotObj = asObj(rawSlot);
            if (!slotObj) continue;
            addSlot(slotObj.id, cliKey, slotObj.enabled !== false, slotObj.seedHomeDir, slotObj.upstreamProxyUrl);
          }
        }
      }
    } catch {
      // Fail-safe: unreadable or invalid slot pools file never crashes status inspection
    }
  }

  for (const cli of KNOWN_ACCOUNT_ENV_CLIS) {
    const upper = cli.toUpperCase();
    const accountsRaw = nonEmpty(env[`LEAF_DELEGATE_${upper}_ACCOUNTS_JSON`]);
    if (accountsRaw) {
      try {
        const parsed = JSON.parse(accountsRaw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            const rec = asObj(item);
            if (!rec) continue;
            addSlot(rec.id, cli, rec.enabled !== false, rec.seedHomeDir, rec.upstreamProxyUrl);
          }
        }
      } catch {
        // ignore malformed env JSON
      }
    }
    const seedHome = nonEmpty(env[`LEAF_DELEGATE_${upper}_SEED_HOME`]);
    if (seedHome) {
      const defaultId = `${cli}:default`;
      addSlot(defaultId, cli, true, seedHome, env[`LEAF_DELEGATE_${upper}_UPSTREAM_PROXY_URL`]);
    }
  }

  return slots;
}

export async function readOptionalProbationMetadata(statePath: string | null): Promise<Map<string, ProbationMetadata>> {
  const out = new Map<string, ProbationMetadata>();
  if (!statePath) return out;
  try {
    const parsed = asObj(JSON.parse(await fsp.readFile(statePath, 'utf8')));
    const runtimes = parsed && parsed.version === 1 ? asObj(parsed.runtimes) : null;
    if (!runtimes) return out;
    for (const [id, rawEntry] of Object.entries(runtimes)) {
      if (FORBIDDEN_IDS.has(id)) continue;
      const e = asObj(rawEntry);
      if (!e) continue;
      const rawProbUntil =
        typeof e.authProbationUntil === 'number' && Number.isFinite(e.authProbationUntil)
          ? Math.trunc(e.authProbationUntil)
          : typeof e.probationUntil === 'number' && Number.isFinite(e.probationUntil)
            ? Math.trunc(e.probationUntil)
            : null;
      const rawProbReason = nonEmpty(e.authProbationReason) ?? nonEmpty(e.probationReason);
      if (rawProbUntil !== null || rawProbReason !== null) {
        out.set(id, { probationUntil: rawProbUntil, probationReason: rawProbReason });
      }
    }
  } catch {
    // Missing or unreadable runtime-state.json
  }
  return out;
}

function getLatestActiveFamilyCooldownUntil(entry: ReadOnlyRuntimeEntryState, nowMs: number): number | null {
  if (!entry.cooldownByFamily) return null;
  let maxUntil: number | null = null;
  for (const fam of Object.values(entry.cooldownByFamily)) {
    if (fam.cooldownUntil > nowMs) {
      maxUntil = maxUntil === null ? fam.cooldownUntil : Math.max(maxUntil, fam.cooldownUntil);
    }
  }
  return maxUntil;
}

export function projectLocalEntryToSlotView(
  nodeId: string,
  entry: ReadOnlyRuntimeEntryState,
  probationMeta: ProbationMetadata | undefined,
  nowMs: number,
  env: NodeJS.ProcessEnv,
  hasConfiguredSeedHome: boolean = false,
  clientLocality: ClientLocality = 'local',
): RuntimePoolSlotView {
  const cli = normalizePoolCliName(entry.agentType);
  const reauth = resolveReauthDescriptor(cli, { isLocal: true, clientLocality, env });
  const activeAuthUntil =
    entry.authQuarantinedUntil !== null && entry.authQuarantinedUntil > nowMs ? entry.authQuarantinedUntil : null;
  const activeGlobalCooldownUntil =
    entry.cooldownUntil !== null && entry.cooldownUntil > nowMs ? entry.cooldownUntil : null;
  const activeFamilyCooldownUntil = getLatestActiveFamilyCooldownUntil(entry, nowMs);
  const explicitProbationUntil =
    probationMeta?.probationUntil !== null &&
    probationMeta?.probationUntil !== undefined &&
    probationMeta.probationUntil > nowMs
      ? probationMeta.probationUntil
      : null;

  const isZero429ProbationCooldown =
    activeGlobalCooldownUntil !== null && entry.consecutive429s === 0 && activeFamilyCooldownUntil === null;

  let status: RuntimePoolSlotStatus = 'healthy';
  let quarantineReason: string | null = null;
  let quarantineErrorCode: string | null = null;
  let quarantinedAt: number | null = null;
  let quarantinedUntil: number | null = null;

  if (entry.haltedAt !== null) {
    status = 'halted_fatal';
    quarantineReason = sanitizeRuntimePoolText(entry.haltReason);
    quarantineErrorCode = sanitizeRuntimePoolText(entry.haltErrorCode);
    quarantinedAt = entry.haltedAt;
  } else if (activeAuthUntil !== null || (entry.authQuarantinedAt !== null && entry.authQuarantinedUntil === null)) {
    status = 'auth_required';
    quarantineReason = sanitizeRuntimePoolText(entry.authQuarantineReason);
    quarantineErrorCode = sanitizeRuntimePoolText(entry.authQuarantineErrorCode);
    quarantinedAt = entry.authQuarantinedAt;
    quarantinedUntil = activeAuthUntil;
  } else if (explicitProbationUntil !== null || isZero429ProbationCooldown) {
    status = 'probation';
    quarantineReason = sanitizeRuntimePoolText(
      probationMeta?.probationReason ?? entry.authQuarantineReason ?? 'auth_probation',
    );
    quarantineErrorCode = sanitizeRuntimePoolText(entry.authQuarantineErrorCode ?? 'AUTH_PROBATION');
    quarantinedUntil = explicitProbationUntil ?? activeGlobalCooldownUntil;
  } else if (activeGlobalCooldownUntil !== null || activeFamilyCooldownUntil !== null) {
    status = 'rate_limited';
    quarantineReason = 'rate_limited';
    quarantineErrorCode = 'RATE_LIMITED_429';
  }

  const effectiveCooldownUntil =
    activeGlobalCooldownUntil !== null && activeFamilyCooldownUntil !== null
      ? Math.max(activeGlobalCooldownUntil, activeFamilyCooldownUntil)
      : (activeGlobalCooldownUntil ?? activeFamilyCooldownUntil);

  return {
    nodeId,
    slotId: sanitizeSlotIdForDisplay(entry.id),
    cli,
    status,
    scope: 'slot',
    quarantineReason,
    quarantineErrorCode,
    quarantinedAt,
    quarantinedUntil,
    cooldownUntil: effectiveCooldownUntil,
    consecutive429s: entry.consecutive429s,
    lastUsedAt: entry.lastUsedAt,
    haltedAt: entry.haltedAt,
    reauthMode: reauth.reauthMode,
    reauthSupported: (status !== 'halted_fatal' || hasConfiguredSeedHome) && hasConfiguredSeedHome && reauth.reauthSupported,
    reauthCommandHint: reauth.reauthCommandHint,
    clearAuthSupported: status !== 'halted_fatal' || hasConfiguredSeedHome,
  };
}

export function projectConfiguredOnlySlot(
  nodeId: string,
  slot: LocalConfiguredSlot,
  env: NodeJS.ProcessEnv,
  clientLocality: ClientLocality = 'local',
): RuntimePoolSlotView {
  const reauth = resolveReauthDescriptor(slot.cli, { isLocal: true, clientLocality, env });
  return {
    nodeId,
    slotId: sanitizeSlotIdForDisplay(slot.id),
    cli: slot.cli,
    status: slot.enabled ? 'healthy' : 'unavailable',
    scope: 'slot',
    quarantineReason: null,
    quarantineErrorCode: null,
    quarantinedAt: null,
    quarantinedUntil: null,
    cooldownUntil: null,
    consecutive429s: 0,
    lastUsedAt: null,
    haltedAt: null,
    reauthMode: reauth.reauthMode,
    reauthSupported: slot.enabled && Boolean(slot.seedHomeDir) && reauth.reauthSupported,
    reauthCommandHint: reauth.reauthCommandHint,
    clearAuthSupported: slot.enabled,
  };
}

export function isLocalSingleAccountHostSlot(
  slotId: string,
  cli: string,
  configuredSlots: ReadonlyMap<string, LocalConfiguredSlot>,
  poolEntries?: readonly { readonly id?: string; readonly slotId?: string }[],
): boolean {
  if (slotId !== `${cli}:default`) return false;
  for (const cfg of configuredSlots.values()) {
    if (cfg.cli === cli) return false;
  }
  if (poolEntries && poolEntries.some((e) => (e.id ?? e.slotId) !== slotId)) {
    return false;
  }
  return true;
}

function summarizePools(slots: readonly RuntimePoolSlotView[]): RuntimePoolGroupSummary[] {
  const grouped = new Map<string, RuntimePoolSlotView[]>();
  for (const slot of slots) {
    const key = `${slot.nodeId}\0${slot.cli}`;
    let list = grouped.get(key);
    if (!list) grouped.set(key, (list = []));
    list.push(slot);
  }
  const out: RuntimePoolGroupSummary[] = [];
  for (const list of grouped.values()) {
    list.sort((a, b) => a.slotId.localeCompare(b.slotId));
    const first = list[0]!;
    out.push({
      nodeId: first.nodeId,
      cli: first.cli,
      totalSlots: list.length,
      healthySlots: list.filter((s) => s.status === 'healthy').length,
      probationSlots: list.filter((s) => s.status === 'probation').length,
      authRequiredSlots: list.filter((s) => s.status === 'auth_required').length,
      rateLimitedSlots: list.filter((s) => s.status === 'rate_limited').length,
      haltedSlots: list.filter((s) => s.status === 'halted_fatal').length,
      slots: list,
    });
  }
  out.sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.cli.localeCompare(b.cli));
  return out;
}

export async function listKnownRemoteNodes(
  ctx: RouteContext,
  localNodeId: string,
): Promise<Array<{ nodeId: string; status: string; runtimes: ReadonlyArray<{ agentType: string; health: string }> }>> {
  const byId = new Map<
    string,
    { nodeId: string; status: string; runtimes: ReadonlyArray<{ agentType: string; health: string }> }
  >();

  if (ctx.bridge.listNodes) {
    try {
      const reg = await ctx.bridge.listNodes();
      for (const n of reg.nodes as NodeRecord[]) {
        if (!n.nodeId || n.nodeId === localNodeId) continue;
        byId.set(n.nodeId, { nodeId: n.nodeId, status: n.status, runtimes: n.runtimes ?? [] });
      }
    } catch {
      // Fail-safe when kernel node.list RPC is unavailable
    }
  }

  if (ctx.nodeBridge) {
    try {
      for (const n of ctx.nodeBridge.listNodes()) {
        if (!n.nodeId || n.nodeId === localNodeId) continue;
        const existing = byId.get(n.nodeId);
        byId.set(n.nodeId, {
          nodeId: n.nodeId,
          status: n.connected ? 'online' : (existing?.status ?? 'offline'),
          runtimes: n.runtimes.length > 0 ? n.runtimes : (existing?.runtimes ?? []),
        });
      }
    } catch {
      // ignore live bridge read failure
    }
  }

  return [...byId.values()].sort((a, b) => a.nodeId.localeCompare(b.nodeId));
}

import { type RuntimePoolSlotStatus, type RuntimePoolSlotView, type RuntimePoolGroupSummary, type LocalConfiguredSlot, type ProbationMetadata, RUNTIME_STATE_LOCK_NAME, DEFAULT_REAUTH_CREDENTIAL_LOCK_TIMEOUT_MS, REAUTH_CREDENTIAL_LOCK_HEARTBEAT_MS, SLOT_ISOLATED_ENV_UNSET_KEYS, resolveSlotCredentialLockPathForGateway, buildIsolatedSlotReauthEnv, type AsyncSlotCredentialLockLease, acquireAsyncSlotCredentialLockLease, SAFE_SLOT_ID_RE, FORBIDDEN_IDS, RAW_TRAVERSAL_RE, ANSI_ESCAPE_RE, EMAIL_RE, CREDENTIAL_KV_RE, HOST_PATH_RE, MAX_REASON_CHARS, KNOWN_ACCOUNT_ENV_CLIS, asObj, nonEmpty, validateRuntimePoolNodeId, validateRuntimePoolSlotId, sanitizeRuntimePoolText, sanitizeSlotIdForDisplay, resolveLocalNodeId, isLocalTargetNodeId, resolveRuntimeStatePaths, normalizePoolCliName, SAFE_AUTHORITY_RE, detectClientLocality, resolveReauthDescriptor } from './shared.ts';
export async function collectRuntimePoolsSnapshot(
  ctx: RouteContext,
  nowMs: number = Date.now(),
  opts: { readonly clientLocality?: ClientLocality } = {},
): Promise<{
  readonly localNodeId: string;
  readonly updatedAt: number | null;
  readonly stateRevision: number;
  readonly slots: readonly RuntimePoolSlotView[];
  readonly pools: readonly RuntimePoolGroupSummary[];
}> {
  const env = ctx.env ?? process.env;
  const clientLocality: ClientLocality = opts.clientLocality ?? 'local';
  const localNodeId = resolveLocalNodeId(ctx);
  const paths = resolveRuntimeStatePaths(ctx);
  const [snapshot, probations, configuredSlots] = await Promise.all([
    readRuntimeStateSnapshot({
      dataDir: paths.dataDir,
      runtimeStatePath: paths.statePath,
      nowMs,
    }),
    readOptionalProbationMetadata(paths.statePath),
    loadLocalConfiguredSlots(env),
  ]);

  const slots: RuntimePoolSlotView[] = [];
  const seenLocalIds = new Set<string>();

  for (const entries of snapshot.pools.values()) {
    for (const entry of entries) {
      seenLocalIds.add(entry.id);
      const cli = normalizePoolCliName(entry.agentType);
      const canReauthLocal =
        Boolean(configuredSlots.get(entry.id)?.seedHomeDir) ||
        isLocalSingleAccountHostSlot(entry.id, cli, configuredSlots, entries);
      slots.push(
        projectLocalEntryToSlotView(localNodeId, entry, probations.get(entry.id), nowMs, env, canReauthLocal, clientLocality),
      );
    }
  }

  for (const cfgSlot of configuredSlots.values()) {
    if (seenLocalIds.has(cfgSlot.id)) continue;
    slots.push(projectConfiguredOnlySlot(localNodeId, cfgSlot, env, clientLocality));
  }

  const remoteNodes = await listKnownRemoteNodes(ctx, localNodeId);
  for (const remote of remoteNodes) {
    for (const rt of remote.runtimes) {
      const cli = normalizePoolCliName(rt.agentType);
      const reauth = resolveReauthDescriptor(cli, { isLocal: false, env });
      const status: RuntimePoolSlotStatus =
        remote.status === 'offline'
          ? 'offline'
          : rt.health === 'healthy'
            ? 'healthy'
            : rt.health === 'degraded'
              ? 'degraded'
              : 'unavailable';
      slots.push({
        nodeId: remote.nodeId,
        slotId: `${cli}:pool`,
        cli,
        status,
        scope: 'node_aggregate',
        quarantineReason: status === 'healthy' ? null : status,
        quarantineErrorCode: null,
        quarantinedAt: null,
        quarantinedUntil: null,
        cooldownUntil: null,
        consecutive429s: 0,
        lastUsedAt: null,
        haltedAt: null,
        reauthMode: reauth.reauthMode,
        reauthSupported: false,
        reauthCommandHint: reauth.reauthCommandHint,
        clearAuthSupported: false,
      });
    }
  }

  slots.sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.cli.localeCompare(b.cli) || a.slotId.localeCompare(b.slotId));

  return {
    localNodeId,
    updatedAt: snapshot.updatedAt,
    stateRevision: snapshot.stateRevision,
    slots,
    pools: summarizePools(slots),
  };
}

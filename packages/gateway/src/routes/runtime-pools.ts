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
import type { NodeRecord } from '../../../kernel/src/index.ts';
import {
  SAFE_LEAF_NODE_ID_RE,
  cliSlotProxyEnv,
  normalizeCliCatalogId,
  type CanonicalCliCatalogId,
} from '../../../node/src/index.ts';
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
} from '../../../platform/src/index.ts';
import { isSecureRequest, isTrustedProxyRequest, sendError, sendJson } from '../auth.ts';
import { isLoopbackAddress, resolveDbDir } from '../config.ts';
import {
  admitAuth,
  admitRoute,
  readJsonBody,
  safeDecodeURIComponent,
  sendCaughtRouteError,
  type GatewaySlotReauthenticatedHook,
  type RouteContext,
  type RouteRequest,
} from './context.ts';
import {
  handleCliActionJobRoutes,
  findActiveCliOnboardingActionJob,
  getCliOnboardingFallbackCommand,
  startCliOnboardingActionJob,
  type CliReauthMode,
  type ClientLocality,
} from './onboarding-cli-actions.ts';
import { invalidateCliProbeCacheForCli } from './onboarding-cli-models.ts';
import { invalidateRecentCliScan } from './onboarding-local-tools.ts';
import { autoResumeHeldActorsBestEffort } from './settings.ts';
import { publishSettingsUpdated } from './sync-and-sse.ts';
import { isManagedRuntimeMode } from '../managed-runtime.ts';

export type RuntimePoolSlotStatus =
  | 'healthy'
  | 'probation'
  | 'auth_required'
  | 'rate_limited'
  | 'halted_fatal'
  | 'degraded'
  | 'unavailable'
  | 'offline';

export interface RuntimePoolSlotView {
  readonly nodeId: string;
  readonly slotId: string;
  readonly cli: string;
  readonly status: RuntimePoolSlotStatus;
  readonly scope: 'slot' | 'node_aggregate';
  readonly quarantineReason: string | null;
  readonly quarantineErrorCode: string | null;
  readonly quarantinedAt: number | null;
  readonly quarantinedUntil: number | null;
  readonly cooldownUntil: number | null;
  readonly consecutive429s: number;
  readonly lastUsedAt: number | null;
  readonly haltedAt: number | null;
  readonly reauthMode: CliReauthMode;
  readonly reauthSupported: boolean;
  readonly reauthCommandHint: string;
  readonly clearAuthSupported: boolean;
}

export interface RuntimePoolGroupSummary {
  readonly nodeId: string;
  readonly cli: string;
  readonly totalSlots: number;
  readonly healthySlots: number;
  readonly probationSlots: number;
  readonly authRequiredSlots: number;
  readonly rateLimitedSlots: number;
  readonly haltedSlots: number;
  readonly slots: readonly RuntimePoolSlotView[];
}

interface LocalConfiguredSlot {
  readonly id: string;
  readonly cli: string;
  readonly enabled: boolean;
  readonly seedHomeDir: string | null;
  readonly upstreamProxyUrl: string | null;
}

interface ProbationMetadata {
  readonly probationUntil: number | null;
  readonly probationReason: string | null;
}

const RUNTIME_STATE_LOCK_NAME = 'runtime-state.lock';
const DEFAULT_REAUTH_CREDENTIAL_LOCK_TIMEOUT_MS = 5_000;
const REAUTH_CREDENTIAL_LOCK_HEARTBEAT_MS = 10_000;
const SLOT_ISOLATED_ENV_UNSET_KEYS = [
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'GEMINI_CLI_HOME',
  'GEMINI_HOME',
  'AGY_HOME',
  'KIMI_CODE_HOME',
  'OAR_PI_AGENT_DIR',
  'PI_CODING_AGENT_DIR',
  'OPENCODE_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
] as const;

export function resolveSlotCredentialLockPathForGateway(
  ctx: RouteContext,
  slotId: string,
  seedHomeDir: string,
): string {
  const env = ctx.env ?? process.env;
  const paths = resolveRuntimeStatePaths(ctx);
  const safeSlot = slotId.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (paths.dataDir) {
    return path.join(paths.dataDir, RUNTIME_LOCKS_DIR_NAME, `slot-cred-${safeSlot}.lock`);
  }
  const envDb = env.LEAF_STATE_DB?.trim();
  if (envDb) {
    return path.join(path.dirname(path.resolve(envDb)), RUNTIME_LOCKS_DIR_NAME, `slot-cred-${safeSlot}.lock`);
  }
  const seedKey = crypto.createHash('sha256').update(path.resolve(seedHomeDir)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), 'leaf-slot-cred-locks', seedKey, RUNTIME_LOCKS_DIR_NAME, `slot-cred-${safeSlot}.lock`);
}

export function buildIsolatedSlotReauthEnv(
  seedHomeDir: string,
  cliId: CanonicalCliCatalogId,
  upstreamProxyUrl?: string | null,
): {
  readonly envAdditions: Record<string, string>;
  readonly envUnset: readonly string[];
} {
  const resolvedSeed = path.resolve(seedHomeDir);
  const geminiDir = path.join(resolvedSeed, '.gemini');
  const envAdditions: Record<string, string> = {
    ...cliSlotProxyEnv(upstreamProxyUrl),
    HOME: resolvedSeed,
    XDG_CONFIG_HOME: path.join(resolvedSeed, '.config'),
    XDG_DATA_HOME: path.join(resolvedSeed, '.local', 'share'),
    XDG_STATE_HOME: path.join(resolvedSeed, '.local', 'state'),
    XDG_CACHE_HOME: path.join(resolvedSeed, '.cache'),
    CLAUDE_CONFIG_DIR: path.join(resolvedSeed, '.claude'),
    CODEX_HOME: path.join(resolvedSeed, '.codex'),
    GEMINI_CLI_HOME: geminiDir,
    ...(cliId === 'cli-antigravity'
      ? {
          GEMINI_HOME: geminiDir,
          AGY_HOME: path.join(geminiDir, 'antigravity-cli'),
        }
      : {}),
    KIMI_CODE_HOME: path.join(resolvedSeed, '.kimi-code'),
    PI_CODING_AGENT_DIR: path.join(resolvedSeed, '.pi', 'agent'),
    OPENCODE_CONFIG_DIR: path.join(resolvedSeed, '.config', 'opencode'),
    USERPROFILE: resolvedSeed,
    APPDATA: path.join(resolvedSeed, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(resolvedSeed, 'AppData', 'Local'),
  };
  return {
    envAdditions,
    envUnset: SLOT_ISOLATED_ENV_UNSET_KEYS,
  };
}

interface AsyncSlotCredentialLockLease {
  readonly release: () => Promise<void>;
}

async function acquireAsyncSlotCredentialLockLease(
  lockPath: string,
  opts: {
    readonly timeoutMs: number;
    readonly slotId: string;
  },
): Promise<AsyncSlotCredentialLockLease> {
  let releaseHolder!: () => void;
  const holdPromise = new Promise<void>((resolve) => {
    releaseHolder = resolve;
  });
  let resolveAcquired!: () => void;
  let rejectAcquired!: (err: unknown) => void;
  const acquiredPromise = new Promise<void>((resolve, reject) => {
    resolveAcquired = resolve;
    rejectAcquired = reject;
  });

  const lockRun = withFileLock(
    lockPath,
    async () => {
      resolveAcquired();
      await holdPromise;
    },
    {
      timeoutMs: opts.timeoutMs,
      pollMs: 15,
      heartbeatMs: REAUTH_CREDENTIAL_LOCK_HEARTBEAT_MS,
      metadata: { op: 'gateway-reauth', slotId: opts.slotId },
    },
  ).catch((err) => {
    rejectAcquired(err);
    throw err;
  });
  // Avoid unhandled rejection if caller catches acquiredPromise failure
  lockRun.catch(() => undefined);

  await acquiredPromise;
  let released = false;
  return {
    release: async () => {
      if (!released) {
        released = true;
        releaseHolder();
      }
      await lockRun.catch(() => undefined);
    },
  };
}
const SAFE_SLOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const RAW_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)|%2e%2e|%2f|%5c|\\|\x00/i;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const CREDENTIAL_KV_RE =
  /\b(?:refresh_token|access_token|id_token|client_secret|api_key|apikey|authorization|cookie|password|secret|token)\s*[:=]\s*["']?[^\s,;}"']+["']?/gi;
const HOST_PATH_RE =
  /(?<![A-Za-z0-9+.-]:\/\/)(?<![A-Za-z0-9_./-])(?:\/(?:Users|home|root|srv|opt|var|private|etc|mnt|Volumes|dev\/shm|tmp)\/[^\s"'`<>|;,)}\]]+|[A-Za-z]:\\[^\s"'`<>|;,)}\]]+)/g;
const MAX_REASON_CHARS = 240;
const KNOWN_ACCOUNT_ENV_CLIS = ['codex', 'claude', 'agy', 'opencode', 'devin', 'kimi', 'pi'] as const;

function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function nonEmpty(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : null;
}

export function validateRuntimePoolNodeId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (trimmed.includes('..') || FORBIDDEN_IDS.has(trimmed)) return null;
  if (!SAFE_LEAF_NODE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function validateRuntimePoolSlotId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  if (trimmed.includes('..') || FORBIDDEN_IDS.has(trimmed)) return null;
  if (!SAFE_SLOT_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeRuntimePoolText(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = redactSecrets(raw.replace(ANSI_ESCAPE_RE, ''))
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(CREDENTIAL_KV_RE, '[REDACTED]')
    .replace(HOST_PATH_RE, '[REDACTED_PATH]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_REASON_CHARS ? `${cleaned.slice(0, MAX_REASON_CHARS - 1)}…` : cleaned;
}

function sanitizeSlotIdForDisplay(rawId: string): string {
  const trimmed = rawId.trim();
  if (EMAIL_RE.test(trimmed)) {
    EMAIL_RE.lastIndex = 0;
    return trimmed.replace(EMAIL_RE, '[REDACTED_EMAIL]');
  }
  EMAIL_RE.lastIndex = 0;
  return redactSecrets(trimmed);
}

function resolveLocalNodeId(ctx: RouteContext): string {
  const envNodeId = ctx.env?.LEAF_NODE_ID?.trim();
  if (envNodeId) {
    const valid = validateRuntimePoolNodeId(envNodeId);
    if (valid) return valid;
  }
  return 'local';
}

function isLocalTargetNodeId(targetNodeId: string, localNodeId: string): boolean {
  return targetNodeId === localNodeId || targetNodeId === 'local';
}

function resolveRuntimeStatePaths(ctx: RouteContext): {
  readonly dataDir: string | null;
  readonly statePath: string | null;
  readonly lockPath: string | null;
} {
  const env = ctx.env ?? process.env;
  const explicitState = env.LEAF_RUNTIME_STATE_PATH?.trim();
  if (explicitState) {
    const statePath = path.resolve(explicitState);
    const dataDir = env.LEAF_DATA_DIR?.trim() ? path.resolve(env.LEAF_DATA_DIR.trim()) : path.dirname(statePath);
    return {
      dataDir,
      statePath,
      lockPath: path.join(dataDir, RUNTIME_LOCKS_DIR_NAME, RUNTIME_STATE_LOCK_NAME),
    };
  }
  const explicitDataDir = env.LEAF_DATA_DIR?.trim();
  const dbDataDir = resolveDataDirFromSqliteDb(ctx.store.db);
  const cfgDataDir = resolveDbDir(ctx.config.stateDbPath, '');
  const dataDir = explicitDataDir
    ? path.resolve(explicitDataDir)
    : dbDataDir
      ? path.resolve(dbDataDir)
      : cfgDataDir
        ? path.resolve(cfgDataDir)
        : null;
  if (!dataDir) return { dataDir: null, statePath: null, lockPath: null };
  return {
    dataDir,
    statePath: path.join(dataDir, RUNTIME_STATE_FILE_NAME),
    lockPath: path.join(dataDir, RUNTIME_LOCKS_DIR_NAME, RUNTIME_STATE_LOCK_NAME),
  };
}

function normalizePoolCliName(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (!trimmed) return 'default';
  return parseCanonicalCliDriverName(trimmed) ?? trimmed;
}

const SAFE_AUTHORITY_RE = /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i;

/**
 * Auto-detects whether the browser session is local-loopback (same machine as Gateway)
 * or remote-server (via non-loopback host, trusted HTTPS proxy publicOrigin,
 * or non-loopback TCP peer).
 */
export function detectClientLocality(
  req: IncomingMessage,
  ctx: Pick<RouteContext, 'config'>,
): { readonly clientLocality: ClientLocality; readonly publicOrigin: string | null } {
  const trustProxy = ctx.config.trustProxy;
  const trustedProxy = isTrustedProxyRequest(req, trustProxy);
  const isSecure = isSecureRequest(req, trustProxy);
  const rawForwardedHost = trustedProxy ? req.headers['x-forwarded-host'] : undefined;
  const forwardedHost =
    typeof rawForwardedHost === 'string'
      ? rawForwardedHost.split(',')[0]?.trim() ?? ''
      : Array.isArray(rawForwardedHost)
        ? rawForwardedHost[0]?.split(',')[0]?.trim() ?? ''
        : '';
  const rawHost = forwardedHost || (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
  if (rawHost && SAFE_AUTHORITY_RE.test(rawHost)) {
    const scheme = isSecure ? 'https' : 'http';
    const parsed = URL.parse(`${scheme}://${rawHost}`);
    if (parsed) {
      const hostname = parsed.hostname.replace(/\.$/, '').toLowerCase();
      const isLoopbackHost =
        isLoopbackAddress(hostname) || hostname === 'localhost' || hostname.endsWith('.localhost');
      const isUnspecified = hostname === '0.0.0.0' || hostname === '[::]' || hostname === '::';
      if (!isLoopbackHost && !isUnspecified) {
        return {
          clientLocality: 'remote',
          publicOrigin: parsed.origin,
        };
      }
    }
  }
  const hasProxyHeader = (name: string): boolean => {
    const raw = req.headers[name];
    if (typeof raw === 'string') return raw.trim().length > 0;
    if (Array.isArray(raw)) return raw.some((item) => typeof item === 'string' && item.trim().length > 0);
    return false;
  };
  if (
    hasProxyHeader('x-forwarded-for') ||
    hasProxyHeader('x-forwarded-host') ||
    hasProxyHeader('x-forwarded-proto') ||
    hasProxyHeader('remote-user') ||
    hasProxyHeader('cf-connecting-ip')
  ) {
    return { clientLocality: 'remote', publicOrigin: null };
  }
  const remoteAddr = req.socket?.remoteAddress?.trim() ?? '';
  if (remoteAddr && !isLoopbackAddress(remoteAddr)) {
    return { clientLocality: 'remote', publicOrigin: null };
  }
  return { clientLocality: 'local', publicOrigin: null };
}

function resolveReauthDescriptor(
  cli: string,
  opts: { readonly isLocal: boolean; readonly clientLocality?: ClientLocality; readonly env?: NodeJS.ProcessEnv },
): {
  readonly cliId: CanonicalCliCatalogId | null;
  readonly reauthMode: CliReauthMode;
  readonly reauthSupported: boolean;
  readonly reauthCommandHint: string;
} {
  const canonical = normalizePoolCliName(cli);
  const cliId = normalizeCliCatalogId(canonical);
  if (!cliId) {
    return {
      cliId: null,
      reauthMode: 'terminal_command',
      reauthSupported: false,
      reauthCommandHint: `${canonical} login`,
    };
  }
  const locality: ClientLocality = opts.clientLocality ?? 'local';
  const useCodexDeviceAuth = cliId === 'cli-codex';
  const reauthCommandHint = getCliOnboardingFallbackCommand(cliId, 'login', process.platform, {
    deviceAuth: useCodexDeviceAuth ? true : undefined,
    env: opts.env,
  });
  if (!opts.isLocal) {
    return { cliId, reauthMode: 'terminal_command', reauthSupported: false, reauthCommandHint };
  }
  switch (cliId) {
    case 'cli-codex':
    case 'cli-kimi':
      return { cliId, reauthMode: 'device_auth', reauthSupported: true, reauthCommandHint };
    case 'cli-claude-code':
      return {
        cliId,
        reauthMode: locality === 'remote' ? 'manual_code' : 'browser_url',
        reauthSupported: true,
        reauthCommandHint,
      };
    case 'cli-antigravity':
      return { cliId, reauthMode: 'manual_code', reauthSupported: true, reauthCommandHint };
    case 'cli-devin':
    case 'cli-opencode':
      return { cliId, reauthMode: 'terminal_command', reauthSupported: false, reauthCommandHint };
    default:
      return {
        cliId,
        reauthMode: locality === 'remote' ? 'terminal_command' : 'browser_url',
        reauthSupported: locality !== 'remote',
        reauthCommandHint,
      };
  }
}

async function loadLocalConfiguredSlots(env: NodeJS.ProcessEnv): Promise<Map<string, LocalConfiguredSlot>> {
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

async function readOptionalProbationMetadata(statePath: string | null): Promise<Map<string, ProbationMetadata>> {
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

function projectLocalEntryToSlotView(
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

function projectConfiguredOnlySlot(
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

function isLocalSingleAccountHostSlot(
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

async function listKnownRemoteNodes(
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

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  let tmpCreated = true;
  try {
    await fsp.writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    await renameWithRetry(tmpPath, filePath, { maxAttempts: 4, baseDelayMs: 15 });
    tmpCreated = false;
  } finally {
    if (tmpCreated) {
      try { await fsp.unlink(tmpPath); } catch { /* best-effort cleanup */ }
    }
  }
}

export type ClearLocalSlotAuthResult =
  | {
      readonly ok: true;
      readonly cleared: boolean;
      readonly alreadyHealthy: boolean;
      readonly stateRevision: number;
      readonly reauthEpoch?: number;
      readonly slot: RuntimePoolSlotView;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly error: string;
    };

const DEFAULT_EXECD_EVICT_TIMEOUT_MS = 5_000;

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveExecdSocketConnectPath(rawSock: string): Promise<string> {
  if (isWindowsNamedPipe(rawSock)) {
    return normalizeWindowsNamedPipe(rawSock);
  }
  const canonical = path.resolve(rawSock);
  const shortened = resolveShortPosixSocketPath({
    canonical,
    shortPrefix: 'e',
    reserveSiblingTemp: true,
  }).address;
  if (shortened !== canonical && !(await pathExists(shortened)) && (await pathExists(canonical))) {
    return canonical;
  }
  return shortened;
}

async function evictExecdRuntimeSlot(opts: {
  readonly socketPath: string;
  readonly slotId: string;
  readonly cli?: string;
  readonly authToken?: string;
  readonly timeoutMs?: number;
}): Promise<{ readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number }> {
  const rawSock = opts.socketPath.trim();
  const runtimeId = opts.slotId.trim();
  if (!rawSock || !runtimeId) {
    return { evictedImmediate: 0, markedInUse: 0, total: 0 };
  }
  const connectPath = await resolveExecdSocketConnectPath(rawSock);
  assertRuntimeResource(connectPath, 'socket', 'client');
  const rawToken = opts.authToken;
  const authToken = typeof rawToken === 'string' && rawToken.trim().length > 0 ? rawToken.trim() : undefined;
  const provider = typeof opts.cli === 'string' && opts.cli.trim().length > 0 ? opts.cli.trim() : undefined;
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.min(Math.floor(opts.timeoutMs), 30_000)
      : DEFAULT_EXECD_EVICT_TIMEOUT_MS;

  return await new Promise((resolve, reject) => {
    const id = `gw-evict-${crypto.randomBytes(6).toString('hex')}`;
    let sock: net.Socket;
    try {
      sock = net.createConnection(connectPath);
    } catch (err) {
      reject(
        new Error(
          `execd: Failed to connect to leaf-execd at "${connectPath}": ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
      return;
    }
    sock.setEncoding('utf8');
    let settled = false;
    let buf = '';

    const finish = (
      err: Error | null,
      value?: { readonly evictedImmediate: number; readonly markedInUse: number; readonly total: number },
    ) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!sock.destroyed) sock.destroy();
      if (err) reject(err);
      else resolve(value!);
    };

    const processLine = (line: string): boolean => {
      if (!line) return false;
      let msg: Record<string, unknown> | null = null;
      try {
        msg = asObj(JSON.parse(line));
      } catch (parseErr) {
        finish(new Error(`execd: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`));
        return true;
      }
      if (!msg) return false;
      if (typeof msg.id === 'string' && msg.id !== id && msg.id !== 'unknown') return false;
      if (msg.stream === true) return false;
      if (msg.ok === true) {
        const resObj = asObj(msg.result) ?? asObj(msg.data);
        const evictedImmediate =
          resObj && typeof resObj.evictedImmediate === 'number' && Number.isFinite(resObj.evictedImmediate)
            ? Math.max(0, Math.floor(resObj.evictedImmediate))
            : 0;
        const markedInUse =
          resObj && typeof resObj.markedInUse === 'number' && Number.isFinite(resObj.markedInUse)
            ? Math.max(0, Math.floor(resObj.markedInUse))
            : 0;
        const total =
          resObj && typeof resObj.total === 'number' && Number.isFinite(resObj.total)
            ? Math.max(0, Math.floor(resObj.total))
            : evictedImmediate + markedInUse;
        finish(null, { evictedImmediate, markedInUse, total });
        return true;
      }
      const errObj = asObj(msg.error);
      const errMsg =
        (errObj && typeof errObj.message === 'string' && errObj.message.trim()) ||
        (errObj && typeof errObj.code === 'string' && errObj.code.trim()) ||
        'Execd RPC failed';
      finish(new Error(`execd: ${errMsg}`));
      return true;
    };

    const timer = setTimeout(() => {
      finish(new Error(`execd: Execd RPC "delegate.evict_runtime" timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    sock.once('error', (err) => {
      finish(new Error(`execd: ${err.message || 'socket connection error'}`));
    });
    sock.once('close', () => {
      if (!settled && buf.trim()) {
        processLine(buf.trim());
      }
      finish(new Error('execd: Execd socket closed before response for "delegate.evict_runtime"'));
    });
    sock.once('connect', () => {
      const frame = JSON.stringify({
        id,
        method: 'delegate.evict_runtime',
        ...(authToken !== undefined ? { token: authToken } : {}),
        params: {
          runtimeId,
          ...(provider !== undefined ? { provider } : {}),
        },
      });
      sock.write(`${frame}\n`);
    });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (processLine(line)) return;
        nl = buf.indexOf('\n');
      }
    });
  });
}

export function createExecdSlotReauthenticatedHook(
  env: NodeJS.ProcessEnv = process.env,
  opts: { readonly timeoutMs?: number } = {},
): GatewaySlotReauthenticatedHook {
  return async ({ slotId, cli }) => {
    const execdSock = env.LEAF_EXECD_SOCK?.trim();
    if (!execdSock) return;
    const res = await evictExecdRuntimeSlot({
      socketPath: execdSock,
      slotId,
      cli,
      authToken: env.LEAF_EXECD_AUTH_TOKEN,
      timeoutMs: opts.timeoutMs,
    });
    return { recycledCount: res.evictedImmediate };
  };
}

async function mutateLocalRuntimeStateClearAuthLocked(
  ctx: RouteContext,
  nodeId: string,
  slotId: string,
  nowMs: number,
  opts: { readonly recordReauthEpoch?: boolean; readonly allowHostSingleAccountCli?: string } = {},
): Promise<ClearLocalSlotAuthResult> {
  const env = ctx.env ?? process.env;
  const paths = resolveRuntimeStatePaths(ctx);
  if (!paths.dataDir || !paths.statePath) {
    return { ok: false, status: 503, code: 'RUNTIME_STATE_UNAVAILABLE', error: 'Runtime state directory is unavailable' };
  }

  const [configuredSlots, preSnapshot] = await Promise.all([
    loadLocalConfiguredSlots(env),
    readRuntimeStateSnapshot({
      dataDir: paths.dataDir,
      runtimeStatePath: paths.statePath,
      nowMs,
    }),
  ]);

  let existingEntry: ReadOnlyRuntimeEntryState | null = null;
  let existingPoolEntries: readonly ReadOnlyRuntimeEntryState[] | undefined;
  for (const entries of preSnapshot.pools.values()) {
    const found = entries.find((e) => e.id === slotId);
    if (found) {
      existingEntry = found;
      existingPoolEntries = entries;
      break;
    }
  }

  const configuredSlot = configuredSlots.get(slotId) ?? null;
  const hostSingleAccountCli = opts.allowHostSingleAccountCli ? normalizePoolCliName(opts.allowHostSingleAccountCli) : null;
  if (!existingEntry && !configuredSlot && !hostSingleAccountCli) {
    return { ok: false, status: 404, code: 'SLOT_NOT_FOUND', error: `Runtime slot "${slotId}" not found on node "${nodeId}"` };
  }

  // Keep legacy sentinel-only slots fail-closed. A fatal slot can be recovered
  // in-band once Gateway has trusted local slot configuration (or the host's
  // single-account default), which is also the only case where reauth has a
  // server-side credential home to target.
  const existingCli = existingEntry ? normalizePoolCliName(existingEntry.agentType) : null;
  const isHostSingleAccountSlot = existingCli
    ? isLocalSingleAccountHostSlot(slotId, existingCli, configuredSlots, existingPoolEntries)
    : false;
  const canRecoverFatal =
    Boolean(configuredSlot?.seedHomeDir) || Boolean(hostSingleAccountCli) || isHostSingleAccountSlot;
  if (existingEntry && existingEntry.haltedAt !== null && !canRecoverFatal) {
    return {
      ok: false,
      status: 409,
      code: 'SLOT_HALTED_FATAL',
      error: `Runtime slot "${slotId}" is fatally halted (403 sentinel) and cannot be cleared via clear-auth`,
    };
  }

  let cleared = false;
  let stateRevision = preSnapshot.stateRevision;
  let stampedReauthEpoch: number | undefined;
  const recordReauthEpoch = opts.recordReauthEpoch === true;
  const sentinelPath = path.join(
    paths.dataDir,
    RUNTIME_LOCKS_DIR_NAME,
    `${RUNTIME_HALT_SENTINEL_PREFIX}${slotId.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`,
  );
  const hadFatalSentinel = await pathExists(sentinelPath);

  let rawStateText: string | null = null;
  let stateReadFailed = false;
  try {
    rawStateText = await fsp.readFile(paths.statePath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      stateReadFailed = true;
    }
  }

  if (stateReadFailed) {
    return { ok: false, status: 500, code: 'RUNTIME_STATE_CORRUPT', error: 'Persisted runtime-state.json is invalid JSON' };
  }

  if (rawStateText !== null || recordReauthEpoch) {
    let parsed: Record<string, unknown> | null = null;
    if (rawStateText !== null) {
      try {
        parsed = asObj(JSON.parse(rawStateText));
      } catch {
        return { ok: false, status: 500, code: 'RUNTIME_STATE_CORRUPT', error: 'Persisted runtime-state.json is invalid JSON' };
      }
    } else {
      parsed = { version: 1, stateRevision: 0, updatedAt: nowMs, runtimes: {} };
    }
    const runtimes = parsed && parsed.version === 1 ? asObj(parsed.runtimes) : null;
    if (!parsed || !runtimes) {
      return { ok: false, status: 500, code: 'RUNTIME_STATE_CORRUPT', error: 'Persisted runtime-state.json has invalid schema' };
    }

    const inferredCli = configuredSlot ? normalizePoolCliName(configuredSlot.cli) : hostSingleAccountCli;
    let entry = asObj(runtimes[slotId]);
    if (!entry && recordReauthEpoch) {
      entry = {
        ...(inferredCli ? { agentType: inferredCli } : {}),
        cooldownUntil: null,
        consecutive429s: 0,
        lastUsedAt: null,
        last429At: null,
      };
      runtimes[slotId] = entry;
    }
    if (entry) {
      if (recordReauthEpoch && inferredCli && typeof entry.agentType !== 'string') {
        entry.agentType = inferredCli;
      }
      const hasAuthQuarantine =
        entry.authQuarantinedAt != null ||
        entry.authQuarantinedUntil != null ||
        entry.authQuarantineReason != null ||
        entry.authQuarantineErrorCode != null ||
        entry.authId != null ||
        entry.authRev != null ||
        entry.authProbationAt != null ||
        entry.authProbationUntil != null ||
        entry.authProbationReason != null ||
        entry.authProbationStrikes != null ||
        entry.authProbationId != null ||
        entry.authProbationRev != null ||
        entry.probationUntil != null ||
        entry.probationReason != null ||
        entry.authProbationReason != null;

      const hasFatalHalt =
        entry.haltedAt != null || entry.haltReason != null || entry.haltErrorCode != null;

      const hasZero429Probation =
        typeof entry.cooldownUntil === 'number' &&
        entry.cooldownUntil > nowMs &&
        (entry.consecutive429s === 0 || entry.consecutive429s == null) &&
        (!entry.cooldownByFamily || Object.keys(asObj(entry.cooldownByFamily) ?? {}).length === 0);

      if (hasAuthQuarantine || hasZero429Probation || hasFatalHalt || recordReauthEpoch) {
        if (hasAuthQuarantine || hasZero429Probation || hasFatalHalt) {
          delete entry.authQuarantinedAt;
          delete entry.authQuarantinedUntil;
          delete entry.authQuarantineReason;
          delete entry.authQuarantineErrorCode;
          delete entry.authQuarantineSeedMtimeMs;
          delete entry.authQuarantineSeedHash;
          delete entry.lastAuthAlertAt;
          delete entry.authId;
          delete entry.authRev;
          delete entry.authProbationAt;
          delete entry.authProbationUntil;
          delete entry.authProbationReason;
          delete entry.authProbationStrikes;
          delete entry.authProbationId;
          delete entry.authProbationRev;
          delete entry.probationUntil;
          delete entry.probationReason;
          delete entry.haltedAt;
          delete entry.haltReason;
          delete entry.haltErrorCode;
          if (hasZero429Probation) {
            entry.cooldownUntil = null;
          }
          cleared = true;
        }
        if (recordReauthEpoch) {
          const prevEpoch =
            typeof entry.reauthEpoch === 'number' && Number.isFinite(entry.reauthEpoch) && entry.reauthEpoch > 0
              ? Math.floor(entry.reauthEpoch)
              : 0;
          stampedReauthEpoch = Math.max(prevEpoch + 1, Math.trunc(nowMs));
          entry.reauthEpoch = stampedReauthEpoch;
          const poolsObj = asObj(parsed.pools);
          const activePoolCli = configuredSlot?.enabled ? normalizePoolCliName(configuredSlot.cli) : hostSingleAccountCli;
          if (poolsObj && activePoolCli) {
            const existingPool = Array.isArray(poolsObj[activePoolCli])
              ? (poolsObj[activePoolCli] as unknown[]).filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              : [];
            if (!existingPool.includes(slotId)) {
              poolsObj[activePoolCli] = [...existingPool, slotId];
            }
          }
        }
        const prevRev =
          typeof parsed.stateRevision === 'number' && Number.isFinite(parsed.stateRevision) && parsed.stateRevision >= 0
            ? Math.floor(parsed.stateRevision)
            : 0;
        stateRevision = prevRev + 1;
        parsed.stateRevision = stateRevision;
        parsed.updatedAt = nowMs;
        await writeFileAtomic(paths.statePath, `${JSON.stringify(parsed, null, 2)}\n`);
      }
    }
  }

  // The sentinel is an immutable fail-closed latch during normal operation. It
  // is removed only after the validated, lock-protected recovery mutation above.
  // Treat a removed sentinel as a state transition even when runtime-state.json
  // had no corresponding entry (for example, a legacy sentinel-only slot).
  if (hadFatalSentinel) {
    try {
      await fsp.rm(sentinelPath, { force: true });
      cleared = true;
    } catch {
      return {
        ok: false,
        status: 500,
        code: 'RUNTIME_HALT_SENTINEL_CLEAR_FAILED',
        error: `Failed to clear fatal halt sentinel for runtime slot "${slotId}"`,
      };
    }
  }

  const [postSnapshot, probations] = await Promise.all([
    readRuntimeStateSnapshot({
      dataDir: paths.dataDir,
      runtimeStatePath: paths.statePath,
      nowMs,
    }),
    readOptionalProbationMetadata(paths.statePath),
  ]);
  let updatedSlot: RuntimePoolSlotView | null = null;
  for (const entries of postSnapshot.pools.values()) {
    const found = entries.find((e) => e.id === slotId);
    if (found) {
      const cli = normalizePoolCliName(found.agentType);
      const canReauthLocal =
        Boolean(configuredSlots.get(slotId)?.seedHomeDir) ||
        isLocalSingleAccountHostSlot(slotId, cli, configuredSlots, entries);
      updatedSlot = projectLocalEntryToSlotView(nodeId, found, probations.get(slotId), nowMs, env, canReauthLocal);
      break;
    }
  }
  if (!updatedSlot && configuredSlot) {
    updatedSlot = projectConfiguredOnlySlot(nodeId, configuredSlot, env);
  }
  if (!updatedSlot) {
    return { ok: false, status: 404, code: 'SLOT_NOT_FOUND', error: `Runtime slot "${slotId}" not found on node "${nodeId}"` };
  }

  if (cleared) {
    try {
      process.stderr.write(
        `${JSON.stringify({
          event: 'gateway.runtime_pool.auth_cleared',
          nodeId,
          slotId,
          cli: updatedSlot.cli,
          stateRevision,
          ts: nowMs,
        })}\n`,
      );
    } catch {
      // ignore stderr write error
    }
  }

  return {
    ok: true,
    cleared,
    alreadyHealthy: !cleared,
    stateRevision: postSnapshot.stateRevision,
    ...(stampedReauthEpoch !== undefined ? { reauthEpoch: stampedReauthEpoch } : {}),
    slot: updatedSlot,
  };
}

export async function clearLocalSlotAuthQuarantine(
  ctx: RouteContext,
  nodeId: string,
  slotId: string,
  nowMs: number = Date.now(),
  opts: { readonly recordReauthEpoch?: boolean; readonly allowHostSingleAccountCli?: string } = {},
): Promise<ClearLocalSlotAuthResult> {
  const paths = resolveRuntimeStatePaths(ctx);
  if (!paths.dataDir || !paths.lockPath) {
    return { ok: false, status: 503, code: 'RUNTIME_STATE_UNAVAILABLE', error: 'Runtime state directory is unavailable' };
  }
  return await withFileLock(
    paths.lockPath,
    () => mutateLocalRuntimeStateClearAuthLocked(ctx, nodeId, slotId, nowMs, opts),
    { timeoutMs: 5_000, pollMs: 10 },
  );
}

function sendCsrfOrCaughtError(res: RouteRequest['res'], err: unknown, fallbackCode: string): true {
  return sendCaughtRouteError(res, err, fallbackCode, {
    formatMessage: (e) => sanitizeRuntimePoolText(e instanceof Error ? e.message : String(e)) ?? 'Request failed',
  });
}

export async function handleRuntimePoolRoutes(r: RouteRequest): Promise<boolean> {
  const { ctx, req, res, method, pathname } = r;
  const rawUrlPath = (req.url ?? '/').split('?')[0] ?? '/';

  if (
    rawUrlPath !== '/api/runtime-pools' &&
    !rawUrlPath.startsWith('/api/runtime-pools/') &&
    pathname !== '/api/runtime-pools' &&
    !pathname.startsWith('/api/runtime-pools/')
  ) {
    return false;
  }

  // Reject path traversal / encoded slashes / NUL bytes in raw URL before normalization
  if (rawUrlPath.startsWith('/api/runtime-pools/') && RAW_TRAVERSAL_RE.test(rawUrlPath)) {
    if (!admitAuth(ctx, req, res, method === 'GET' ? 'read' : 'owner')) return true;
    sendError(res, 400, 'INVALID_PARAM', 'Invalid nodeId or slotId parameter (traversal or forbidden characters)');
    return true;
  }

  const managed = isManagedRuntimeMode(ctx.env ?? process.env);

  // 1. GET /api/runtime-pools
  if (pathname === '/api/runtime-pools') {
    if (managed && method !== 'GET') {
      if (!admitAuth(ctx, req, res, 'owner')) return true;
      const msg = '托管在线工作台不支持修改共享账号池';
      sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
      return true;
    }
    if (!admitRoute(r, ['GET'], 'read', { sendAllow: true })) return true;
    const locality = detectClientLocality(req, ctx);
    const snapshot = await collectRuntimePoolsSnapshot(ctx, Date.now(), { clientLocality: locality.clientLocality });
    if (managed) {
      sendJson(res, 200, {
        ok: true,
        managedRuntime: true,
        localNodeId: 'managed',
        clientLocality: locality.clientLocality,
        ...(locality.publicOrigin ? { publicOrigin: locality.publicOrigin } : {}),
        updatedAt: snapshot.updatedAt,
        stateRevision: snapshot.stateRevision,
        reauthSupported: false,
        clearAuthSupported: false,
        slots: [],
        pools: snapshot.pools.map((pool) => ({
          nodeId: 'managed',
          cli: pool.cli,
          totalSlots: pool.totalSlots,
          healthySlots: pool.healthySlots,
          probationSlots: pool.probationSlots,
          authRequiredSlots: pool.authRequiredSlots,
          rateLimitedSlots: pool.rateLimitedSlots,
          haltedSlots: pool.haltedSlots,
          reauthSupported: false,
          clearAuthSupported: false,
          slots: [],
        })),
      });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      localNodeId: snapshot.localNodeId,
      clientLocality: locality.clientLocality,
      ...(locality.publicOrigin ? { publicOrigin: locality.publicOrigin } : {}),
      updatedAt: snapshot.updatedAt,
      stateRevision: snapshot.stateRevision,
      slots: snapshot.slots,
      pools: snapshot.pools,
    });
    return true;
  }

  if (managed) {
    if (!admitAuth(ctx, req, res, method === 'GET' ? 'read' : 'owner')) return true;
    const msg = '托管在线工作台不支持修改共享账号池';
    sendError(res, 403, 'FORBIDDEN', msg, { message: msg });
    return true;
  }

  if (await handleCliActionJobRoutes(r, sendCsrfOrCaughtError)) return true;

  // 4. POST /api/runtime-pools/:nodeId/:slotId/(clear-auth|reauth)
  const actionMatch = /^\/api\/runtime-pools\/([^/]+)\/([^/]+)\/(clear-auth|reauth)$/.exec(pathname);
  if (actionMatch) {
    if (!admitRoute(r, ['POST'], 'owner', { sendAllow: true })) return true;

    const rawNodeId = safeDecodeURIComponent(actionMatch[1]!);
    const rawSlotId = safeDecodeURIComponent(actionMatch[2]!);
    const actionKind = actionMatch[3] as 'clear-auth' | 'reauth';

    const nodeId = validateRuntimePoolNodeId(rawNodeId);
    const slotId = validateRuntimePoolSlotId(rawSlotId);
    if (!nodeId || !slotId) {
      sendError(res, 400, 'INVALID_PARAM', 'Invalid nodeId or slotId parameter');
      return true;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req, Math.min(ctx.config.maxBodyBytes, 16 * 1024));
    } catch (err: unknown) {
      return sendCsrfOrCaughtError(res, err, 'BAD_REQUEST');
    }

    const localNodeId = resolveLocalNodeId(ctx);
    const isLocal = isLocalTargetNodeId(nodeId, localNodeId);

    if (!isLocal) {
      const remoteNodes = await listKnownRemoteNodes(ctx, localNodeId);
      const remote = remoteNodes.find((n) => n.nodeId === nodeId);
      if (!remote) {
        sendError(res, 404, 'NODE_NOT_FOUND', `Unknown node "${nodeId}"`);
        return true;
      }
      sendError(
        res,
        501,
        actionKind === 'clear-auth' ? 'REMOTE_CLEAR_AUTH_UNSUPPORTED' : 'REMOTE_REAUTH_UNSUPPORTED',
        `Remote node "${nodeId}" does not expose an in-band ${actionKind} RPC yet; run recovery on the target node host`,
      );
      return true;
    }

    const effectiveNodeId = localNodeId;

    if (actionKind === 'clear-auth') {
      const result = await clearLocalSlotAuthQuarantine(ctx, effectiveNodeId, slotId);
      if (!result.ok) {
        sendError(res, result.status, result.code, result.error);
        return true;
      }
      const clearedCliId = normalizeCliCatalogId(result.slot.cli);
      if (clearedCliId) {
        invalidateCliProbeCacheForCli(clearedCliId, { prober: ctx.probeCliModels, env: ctx.env });
      }
      invalidateRecentCliScan(ctx.store, clearedCliId ?? undefined);
      // Reset the pool's admission gate before waking actors, even on a retry
      // after only the disk update succeeded. Other slots retain their faults.
      let engineRecovered: boolean;
      try {
        const reset = await ctx.bridge.resetEngineAfterSlotAuth(result.slot.cli, 'slot_clear_auth');
        engineRecovered = reset.previousState === 'halted_fatal';
      } catch {
        sendError(res, 503, 'ENGINE_RESET_FAILED', 'Failed to reset engine health after clearing slot authentication');
        return true;
      }
      const resumedActorIds = await autoResumeHeldActorsBestEffort(ctx, {
        trigger: 'slot_clear_auth',
        matchCli: result.slot.cli,
      });
      publishSettingsUpdated(ctx, ['runtimePools']);
      sendJson(res, 200, {
        ok: true,
        nodeId: effectiveNodeId,
        slotId,
        cleared: result.cleared || engineRecovered,
        alreadyHealthy: result.alreadyHealthy && !engineRecovered,
        stateRevision: result.stateRevision,
        slot: result.slot,
        ...(resumedActorIds.length > 0 ? { resumedActorIds } : {}),
      });
      return true;
    }

    // actionKind === 'reauth'
    const env = ctx.env ?? process.env;
    const detectedLocality = detectClientLocality(req, ctx);
    const effectiveLocality: ClientLocality =
      detectedLocality.clientLocality === 'remote' || body.clientLocality === 'remote' ? 'remote' : 'local';
    const [configuredSlots, snapshot] = await Promise.all([
      loadLocalConfiguredSlots(env),
      collectRuntimePoolsSnapshot(ctx, Date.now(), { clientLocality: effectiveLocality }),
    ]);
    const targetSlot = snapshot.slots.find(
      (s) => s.nodeId === effectiveNodeId && s.slotId === slotId && s.scope === 'slot',
    );
    let targetCli: string;
    const hadPersistedSlot = Boolean(targetSlot);
    if (targetSlot) {
      if (targetSlot.status === 'halted_fatal') {
        const configuredFatalSlot = configuredSlots.get(slotId);
        const canRecoverFatal =
          Boolean(configuredFatalSlot?.seedHomeDir) ||
          isLocalSingleAccountHostSlot(
            slotId,
            targetSlot.cli,
            configuredSlots,
            snapshot.slots.filter((s) => s.nodeId === effectiveNodeId && s.scope === 'slot'),
          );
        if (!canRecoverFatal) {
          sendError(
            res,
            409,
            'SLOT_HALTED_FATAL',
            `Runtime slot "${slotId}" is fatally halted and has no trusted local credential home for re-authentication`,
          );
          return true;
        }
      }
      targetCli = targetSlot.cli;
    } else {
      const defaultMatch = /^([a-z0-9_-]+):default$/i.exec(slotId);
      const candidateCli = defaultMatch ? normalizePoolCliName(defaultMatch[1]) : null;
      const candidateCliId = candidateCli ? normalizeCliCatalogId(candidateCli) : null;
      const existingCliSlots = candidateCli
        ? snapshot.slots.filter((s) => s.nodeId === effectiveNodeId && s.cli === candidateCli && s.scope === 'slot')
        : [];
      if (
        !candidateCli ||
        !candidateCliId ||
        !isLocalSingleAccountHostSlot(slotId, candidateCli, configuredSlots, existingCliSlots)
      ) {
        sendError(res, 404, 'SLOT_NOT_FOUND', `Runtime slot "${slotId}" not found on node "${effectiveNodeId}"`);
        return true;
      }
      targetCli = candidateCli;
    }

    const descriptor = resolveReauthDescriptor(targetCli, {
      isLocal: true,
      clientLocality: effectiveLocality,
      env,
    });
    const cliId = descriptor.cliId;
    if (!cliId || !descriptor.reauthSupported) {
      sendError(
        res,
        409,
        'REAUTH_UNSUPPORTED_IN_MODE',
        `Runtime slot "${slotId}" (${targetCli}) does not support in-app reauth in ${effectiveLocality} mode; run "${descriptor.reauthCommandHint}" in terminal`,
      );
      return true;
    }

    // Resolve server-side seedHomeDir ONLY from trusted local slot configuration (never client input).
    // Fail-closed when Gateway does not have a configured seedHomeDir for a pool slot,
    // while allowing local single-account host HOME login exclusively for unpooled `<cli>:default`.
    const configuredSlot = configuredSlots.get(slotId);
    const configuredSeedHome = configuredSlot?.seedHomeDir ?? null;
    const cliPoolSlots = snapshot.slots.filter((s) => s.nodeId === effectiveNodeId && s.cli === targetCli && s.scope === 'slot');
    const allowHostSingleAccount =
      !configuredSeedHome && isLocalSingleAccountHostSlot(slotId, targetCli, configuredSlots, cliPoolSlots);
    if (!configuredSeedHome && !allowHostSingleAccount) {
      sendError(
        res,
        409,
        'SLOT_SEED_HOME_UNCONFIGURED',
        `Runtime slot "${slotId}" has no server-side configured seedHomeDir on Gateway; refusing in-app reauth to avoid writing to host HOME`,
      );
      return true;
    }

    const sendReauthJobResponse = (job: { readonly jobId: string }): true => {
      const encodedJobId = encodeURIComponent(job.jobId);
      sendJson(res, 200, {
        ok: true,
        nodeId: effectiveNodeId,
        slotId,
        cli: targetCli,
        clientLocality: effectiveLocality,
        pollUrl: `/api/onboarding/cli-action/${encodedJobId}`,
        inputUrl: `/api/runtime-pools/reauth/${encodedJobId}/input`,
        cancelUrl: `/api/onboarding/cli-action/${encodedJobId}/cancel`,
        job,
      });
      return true;
    };

    // Dedup before acquiring the slot credential lock so polling/re-triggering an already running
    // reauth job for this slot returns the active job without self-contention.
    const existingActiveJob = findActiveCliOnboardingActionJob(ctx, {
      cliId,
      action: 'login',
      nodeId: effectiveNodeId,
      slotId,
    });
    if (existingActiveJob) return sendReauthJobResponse(existingActiveJob);

    const isolatedEnv = configuredSeedHome
      ? buildIsolatedSlotReauthEnv(configuredSeedHome, cliId, configuredSlot?.upstreamProxyUrl)
      : (() => {
          const proxy = nonEmpty(env[`LEAF_DELEGATE_${targetCli.toUpperCase()}_UPSTREAM_PROXY_URL`]);
          return { envAdditions: proxy ? cliSlotProxyEnv(proxy) : undefined, envUnset: undefined };
        })();
    const credLockPath = resolveSlotCredentialLockPathForGateway(
      ctx,
      slotId,
      configuredSeedHome ?? env.HOME?.trim() ?? os.homedir(),
    );
    const rawLockTimeout = env.LEAF_REAUTH_CREDENTIAL_LOCK_TIMEOUT_MS?.trim();
    const parsedLockTimeout = rawLockTimeout ? Number.parseInt(rawLockTimeout, 10) : Number.NaN;
    const credLockTimeoutMs =
      Number.isFinite(parsedLockTimeout) && parsedLockTimeout > 0
        ? Math.min(30_000, Math.max(50, parsedLockTimeout))
        : DEFAULT_REAUTH_CREDENTIAL_LOCK_TIMEOUT_MS;

    let lockLease: AsyncSlotCredentialLockLease;
    try {
      lockLease = await acquireAsyncSlotCredentialLockLease(credLockPath, {
        timeoutMs: credLockTimeoutMs,
        slotId,
      });
    } catch {
      const activeDuringWait = findActiveCliOnboardingActionJob(ctx, {
        cliId,
        action: 'login',
        nodeId: effectiveNodeId,
        slotId,
      });
      if (activeDuringWait) return sendReauthJobResponse(activeDuringWait);
      sendError(
        res,
        409,
        'SLOT_CREDENTIAL_LOCKED',
        `Runtime slot "${slotId}" credentials are currently locked by another active sync or reauth operation; please retry shortly`,
      );
      return true;
    }

    const useDeviceAuth =
      cliId === 'cli-codex'
        ? typeof body.deviceAuth === 'boolean'
          ? body.deviceAuth
          : true
        : undefined;

    const runRecycleHook = async (reauthEpoch: number): Promise<{ recycledCount?: number; recycleNote: string }> => {
      let recycledCount: number | undefined;
      let recycleFailedMsg: string | null = null;
      const recycleHook =
        ctx.onSlotReauthenticated ??
        (env.LEAF_EXECD_SOCK?.trim() ? createExecdSlotReauthenticatedHook(env) : undefined);
      if (recycleHook) {
        try {
          const hookRes = await recycleHook({
            nodeId: effectiveNodeId,
            slotId,
            cli: targetCli,
            reauthEpoch,
          });
          if (hookRes && typeof hookRes.recycledCount === 'number' && Number.isFinite(hookRes.recycledCount)) {
            recycledCount = Math.max(0, Math.floor(hookRes.recycledCount));
          }
        } catch (err: unknown) {
          const errMsg = sanitizeRuntimePoolText(err instanceof Error ? err.message : String(err)) ?? 'unknown_error';
          recycleFailedMsg = errMsg;
          try {
            process.stderr.write(
              `${JSON.stringify({
                event: 'gateway.runtime_pool.recycle_failed',
                nodeId: effectiveNodeId,
                slotId,
                cli: targetCli,
                reauthEpoch,
                error: errMsg,
                ts: Date.now(),
              })}\n`,
            );
          } catch {
            // ignore stderr write error
          }
        }
      }
      const recycleNote = recycleFailedMsg
        ? `（常驻进程主动回收失败：${recycleFailedMsg}，下一轮将按新凭证纪元自动重建）`
        : typeof recycledCount === 'number' && recycledCount > 0
          ? `，已回收 ${recycledCount} 个持有旧令牌的常驻进程`
          : '';
      return { recycledCount, recycleNote };
    };

    let job;
    try {
      // Single ownership of lockLease: startCliOnboardingActionJob
      // guarantees onSettled runs on dedup, spec resolution failure, runner error,
      // and after subprocess exit + terminal status commit on finish/cancel/timeout.
      job = await startCliOnboardingActionJob({
        ctx,
        cliId,
        action: 'login',
        workspaceDir: typeof body.workspaceDir === 'string' ? body.workspaceDir : undefined,
        deviceAuth: useDeviceAuth,
        clientLocality: effectiveLocality,
        reauthMode: useDeviceAuth ? 'device_auth' : cliId === 'cli-codex' ? 'browser_url' : descriptor.reauthMode,
        nodeId: effectiveNodeId,
        slotId,
        ...(isolatedEnv.envAdditions ? { envAdditions: isolatedEnv.envAdditions } : {}),
        ...(isolatedEnv.envUnset ? { envUnset: isolatedEnv.envUnset } : {}),
        onSettled: async () => {
          await lockLease.release();
        },
        onSucceeded: async () => {
          // A different CLI can rewrite pools during login, even for a previously listed host slot.
          const cleared = await clearLocalSlotAuthQuarantine(ctx, effectiveNodeId, slotId, Date.now(), {
            recordReauthEpoch: true,
            ...(allowHostSingleAccount ? { allowHostSingleAccountCli: targetCli } : {}),
          });
          const failure = {
            authCleared: false,
            messageSuffix: '，但自动解除隔离失败，请尝试手工解禁。',
          };
          if (!cleared.ok) return failure;
          invalidateRecentCliScan(ctx.store, cliId);
          const effectiveEpoch = cleared.reauthEpoch ?? Date.now();
          const { recycledCount, recycleNote } = await runRecycleHook(effectiveEpoch);
          let engineRecovered: boolean;
          try {
            const reset = await ctx.bridge.resetEngineAfterSlotAuth(targetCli, 'slot_reauth');
            engineRecovered = reset.previousState === 'halted_fatal';
          } catch {
            return failure;
          }
          const resumedActorIds = await autoResumeHeldActorsBestEffort(ctx, {
            trigger: 'slot_reauth',
            matchCli: targetCli,
          });
          publishSettingsUpdated(ctx, ['runtimePools']);
          const resumeNote = resumedActorIds.length > 0 ? `，已自动恢复 ${resumedActorIds.length} 个挂起会话` : '';
          const authCleared = !hadPersistedSlot || cleared.cleared || engineRecovered;
          return {
            authCleared,
            slotStatus: cleared.slot.status,
            reauthEpoch: effectiveEpoch,
            ...(recycledCount !== undefined ? { processesRecycled: recycledCount } : {}),
            messageSuffix: !hadPersistedSlot
              ? `，本机登录状态已刷新${recycleNote}${resumeNote}。`
              : authCleared
                ? `，已自动解除该槽位认证隔离${recycleNote}${resumeNote}。`
                : `，该槽位当前已处于健康状态${recycleNote}${resumeNote}。`,
          };
        },
      });
    } catch (err) {
      await lockLease.release();
      return sendCsrfOrCaughtError(res, err, 'REAUTH_START_FAILED');
    }

    return sendReauthJobResponse(job);
  }

  return false;
}

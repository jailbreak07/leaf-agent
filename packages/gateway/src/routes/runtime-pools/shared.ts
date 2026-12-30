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

export interface LocalConfiguredSlot {
  readonly id: string;
  readonly cli: string;
  readonly enabled: boolean;
  readonly seedHomeDir: string | null;
  readonly upstreamProxyUrl: string | null;
}

export interface ProbationMetadata {
  readonly probationUntil: number | null;
  readonly probationReason: string | null;
}

export const RUNTIME_STATE_LOCK_NAME = 'runtime-state.lock';
export const DEFAULT_REAUTH_CREDENTIAL_LOCK_TIMEOUT_MS = 5_000;
export const REAUTH_CREDENTIAL_LOCK_HEARTBEAT_MS = 10_000;
export const SLOT_ISOLATED_ENV_UNSET_KEYS = [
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

export interface AsyncSlotCredentialLockLease {
  readonly release: () => Promise<void>;
}

export async function acquireAsyncSlotCredentialLockLease(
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
export const SAFE_SLOT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
export const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
export const RAW_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)|%2e%2e|%2f|%5c|\\|\x00/i;
export const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
export const CREDENTIAL_KV_RE =
  /\b(?:refresh_token|access_token|id_token|client_secret|api_key|apikey|authorization|cookie|password|secret|token)\s*[:=]\s*["']?[^\s,;}"']+["']?/gi;
export const HOST_PATH_RE =
  /(?<![A-Za-z0-9+.-]:\/\/)(?<![A-Za-z0-9_./-])(?:\/(?:Users|home|root|srv|opt|var|private|etc|mnt|Volumes|dev\/shm|tmp)\/[^\s"'`<>|;,)}\]]+|[A-Za-z]:\\[^\s"'`<>|;,)}\]]+)/g;
export const MAX_REASON_CHARS = 240;
export const KNOWN_ACCOUNT_ENV_CLIS = ['codex', 'claude', 'agy', 'opencode', 'devin', 'kimi', 'pi'] as const;

export function asObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function nonEmpty(v: unknown): string | null {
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

export function sanitizeSlotIdForDisplay(rawId: string): string {
  const trimmed = rawId.trim();
  if (EMAIL_RE.test(trimmed)) {
    EMAIL_RE.lastIndex = 0;
    return trimmed.replace(EMAIL_RE, '[REDACTED_EMAIL]');
  }
  EMAIL_RE.lastIndex = 0;
  return redactSecrets(trimmed);
}

export function resolveLocalNodeId(ctx: RouteContext): string {
  const envNodeId = ctx.env?.LEAF_NODE_ID?.trim();
  if (envNodeId) {
    const valid = validateRuntimePoolNodeId(envNodeId);
    if (valid) return valid;
  }
  return 'local';
}

export function isLocalTargetNodeId(targetNodeId: string, localNodeId: string): boolean {
  return targetNodeId === localNodeId || targetNodeId === 'local';
}

export function resolveRuntimeStatePaths(ctx: RouteContext): {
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

export function normalizePoolCliName(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (!trimmed) return 'default';
  return parseCanonicalCliDriverName(trimmed) ?? trimmed;
}

export const SAFE_AUTHORITY_RE = /^(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i;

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

export function resolveReauthDescriptor(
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

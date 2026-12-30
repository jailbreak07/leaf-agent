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

import { type RuntimePoolSlotStatus, type RuntimePoolSlotView, type RuntimePoolGroupSummary, type LocalConfiguredSlot, type ProbationMetadata, RUNTIME_STATE_LOCK_NAME, DEFAULT_REAUTH_CREDENTIAL_LOCK_TIMEOUT_MS, REAUTH_CREDENTIAL_LOCK_HEARTBEAT_MS, SLOT_ISOLATED_ENV_UNSET_KEYS, resolveSlotCredentialLockPathForGateway, buildIsolatedSlotReauthEnv, type AsyncSlotCredentialLockLease, acquireAsyncSlotCredentialLockLease, SAFE_SLOT_ID_RE, FORBIDDEN_IDS, RAW_TRAVERSAL_RE, ANSI_ESCAPE_RE, EMAIL_RE, CREDENTIAL_KV_RE, HOST_PATH_RE, MAX_REASON_CHARS, KNOWN_ACCOUNT_ENV_CLIS, asObj, nonEmpty, validateRuntimePoolNodeId, validateRuntimePoolSlotId, sanitizeRuntimePoolText, sanitizeSlotIdForDisplay, resolveLocalNodeId, isLocalTargetNodeId, resolveRuntimeStatePaths, normalizePoolCliName, SAFE_AUTHORITY_RE, detectClientLocality, resolveReauthDescriptor } from './shared.ts';
import { loadLocalConfiguredSlots, readOptionalProbationMetadata, projectLocalEntryToSlotView, projectConfiguredOnlySlot, isLocalSingleAccountHostSlot, listKnownRemoteNodes, collectRuntimePoolsSnapshot } from './snapshot.ts';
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

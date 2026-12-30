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

function sendCsrfOrCaughtError(res: RouteRequest['res'], err: unknown, fallbackCode: string): true {
  return sendCaughtRouteError(res, err, fallbackCode, {
    formatMessage: (e) => sanitizeRuntimePoolText(e instanceof Error ? e.message : String(e)) ?? 'Request failed',
  });
}

import { type RuntimePoolSlotStatus, type RuntimePoolSlotView, type RuntimePoolGroupSummary, type LocalConfiguredSlot, type ProbationMetadata, RUNTIME_STATE_LOCK_NAME, DEFAULT_REAUTH_CREDENTIAL_LOCK_TIMEOUT_MS, REAUTH_CREDENTIAL_LOCK_HEARTBEAT_MS, SLOT_ISOLATED_ENV_UNSET_KEYS, resolveSlotCredentialLockPathForGateway, buildIsolatedSlotReauthEnv, type AsyncSlotCredentialLockLease, acquireAsyncSlotCredentialLockLease, SAFE_SLOT_ID_RE, FORBIDDEN_IDS, RAW_TRAVERSAL_RE, ANSI_ESCAPE_RE, EMAIL_RE, CREDENTIAL_KV_RE, HOST_PATH_RE, MAX_REASON_CHARS, KNOWN_ACCOUNT_ENV_CLIS, asObj, nonEmpty, validateRuntimePoolNodeId, validateRuntimePoolSlotId, sanitizeRuntimePoolText, sanitizeSlotIdForDisplay, resolveLocalNodeId, isLocalTargetNodeId, resolveRuntimeStatePaths, normalizePoolCliName, SAFE_AUTHORITY_RE, detectClientLocality, resolveReauthDescriptor } from './shared.ts';
import { loadLocalConfiguredSlots, readOptionalProbationMetadata, projectLocalEntryToSlotView, projectConfiguredOnlySlot, isLocalSingleAccountHostSlot, listKnownRemoteNodes, collectRuntimePoolsSnapshot } from './snapshot.ts';
import { createExecdSlotReauthenticatedHook, clearLocalSlotAuthQuarantine } from './mutation.ts';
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

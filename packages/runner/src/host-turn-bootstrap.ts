// Bootstrap, boundary retry connection, interrupt routing, and runtime policy hot-reload
// helpers for HostTurnExecutor.

import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExecdClient, SandboxMode } from '../../execd/src/index.ts';
import {
  redactSecrets, type PolicySnapshot, type PolicyStore, type RuntimeRoutingPolicy,
} from '../../platform/src/index.ts';
import type { BoundaryClient, NotifyHandler } from './boundary-client.ts';
import {
  buildRuntimePolicyEnvOverlay, loadConfiguredLocalRuntimes, runtimeSelectorPolicyKey,
} from './host-turn-env.ts';
import { resolveMaxAccountsPerProxy } from './local-runtime-env.ts';
import {
  loadRuntimeSelectorPolicy, profilesFromParsedLocalRuntimes, RuntimeRegistry,
  type RuntimeRegistryAlert,
} from './runtime-registry.ts';
import type { ReadOnlyLocalStore } from './store-ro.ts';
import { PersistentWorkerLifecycleManager, type ExplicitCloseReason } from './worker-lifecycle.ts';
import { isActorOwnedManagedWorktree } from './worktree-gc-coordinator.ts';

export interface HostPolicyRefreshResult {
  readonly snapshot: PolicySnapshot;
  readonly runtimePolicyReloaded: boolean;
  readonly previousPolicyName?: string;
  readonly nextPolicyName?: string;
}

export function resolveRunnerMaxAccountsPerProxy(
  env: NodeJS.ProcessEnv,
  policyMaxAccountsPerProxy?: number,
): number {
  return resolveMaxAccountsPerProxy({
    policyMaxAccountsPerProxy,
    env,
    defaultValue: env.LEAF_RUNTIME_STRICT_ISOLATION === '1' ? 1 : undefined,
  });
}

function schedulePath(baseEnv: NodeJS.ProcessEnv, runtimePolicy?: RuntimeRoutingPolicy) {
  const raw = runtimePolicy?.scheduleConfigPath?.trim() || baseEnv.LEAF_RUNTIME_SHIFT_SCHEDULE_FILE?.trim();
  return raw ? path.resolve(raw) : undefined;
}

function signature(st: fs.Stats) {
  return `${st.mtimeMs}:${st.ino}:${st.size}`;
}

export function statScheduleFileSignature(
  baseEnv: NodeJS.ProcessEnv,
  runtimePolicy: RuntimeRoutingPolicy | undefined,
): string {
  const file = schedulePath(baseEnv, runtimePolicy);
  if (!file) return 'none';
  try {
    return signature(fs.statSync(file));
  } catch {
    return 'missing';
  }
}

export function createExecutorClosedError(): Error & { code: string } {
  return Object.assign(new Error('HostTurnExecutor closed during connect'), { code: 'EXECUTOR_CLOSED' });
}

export async function connectBoundaryWithRetry(
  client: BoundaryClient,
  maxAttempts = 50,
  retryMs = 50,
  opts?: { isClosed?: () => boolean; signal?: AbortSignal },
): Promise<void> {
  const isAborted = (): boolean => Boolean(opts?.isClosed?.() || opts?.signal?.aborted);
  if (isAborted()) throw createExecutorClosedError();

  let lastErr: unknown;
  for (let i = 0; i < maxAttempts; i += 1) {
    if (isAborted()) throw createExecutorClosedError();
    try {
      await client.connect();
      if (isAborted()) {
        await client.close().catch(() => {});
        throw createExecutorClosedError();
      }
      return;
    } catch (err) {
      if (isAborted()) {
        throw err instanceof Error && (err as { code?: string }).code === 'EXECUTOR_CLOSED'
          ? err
          : createExecutorClosedError();
      }
      lastErr = err;
      if (i + 1 >= maxAttempts) break;
      try {
        await delay(retryMs, undefined, opts?.signal ? { signal: opts.signal } : undefined);
      } catch {
        if (isAborted()) throw createExecutorClosedError();
      }
      if (isAborted()) throw createExecutorClosedError();
    }
  }
  throw lastErr ?? new Error('Failed to connect to leaf-kernel socket');
}

export function parseHostSandboxMode(raw: string | undefined, fallback: SandboxMode): SandboxMode {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return fallback;
  if (norm === 'lightweight' || norm === 'local' || norm === 'strict') return norm;
  throw new Error(`Invalid LEAF_SANDBOX_MODE "${raw}": expected lightweight | strict | local`);
}

export function createHostInterruptNotifyHandler(deps: {
  isClosed: () => boolean;
  workerLifecycle: PersistentWorkerLifecycleManager;
  store: ReadOnlyLocalStore;
  execdClient: ExecdClient | undefined;
  env: NodeJS.ProcessEnv;
  closeWorker: (actorId: string, reason: ExplicitCloseReason) => Promise<void>;
}): NotifyHandler {
  return (notify) => {
    if (deps.isClosed() || notify.event !== 'interrupt') return;
    const p = (notify.payload && typeof notify.payload === 'object' ? notify.payload : undefined) as
      | { actorId?: string; reason?: string }
      | undefined;
    const targetActorId = p?.actorId ?? notify.actorId;
    if (!targetActorId) return;
    const rec = deps.workerLifecycle.get(targetActorId);
    if (rec?.state === 'closed') return;
    const reason = (p?.reason ?? notify.reason ?? '').trim();
    const actor = deps.store.actors.get(targetActorId);
    const isTerminalActor = !actor || actor.status === 'killed' || actor.status === 'closed';
    const isExplicitClose =
      reason === 'actor_killed' || reason === 'actor_closed' || reason === 'actor_cancelled' ||
      reason === 'actor_exited' || reason === 'actor_terminated' ||
      reason === 'killed' || reason === 'killed_by_cli' ||
      reason === 'issue_closed' || reason === 'issue_merged' || reason === 'issue_cancelled' ||
      reason === 'explicit_kill' || reason === 'user_delete';
    const actorWorktreePath = actor?.workspace?.kind === 'worktree' ? actor.workspace.root : (actor?.workDir ?? null);
    const hasManagedWorktree = Boolean(
      deps.execdClient && actor?.kind === 'worker' &&
      isActorOwnedManagedWorktree(targetActorId, actorWorktreePath, { env: deps.env }),
    );
    const hasExecdWorkerCleanup = Boolean(
      deps.execdClient && actor?.kind === 'worker' && (isTerminalActor || isExplicitClose),
    );
    if (!rec && !hasManagedWorktree && !hasExecdWorkerCleanup) return;
    if (isTerminalActor || isExplicitClose) {
      const closeReason: ExplicitCloseReason =
        actor?.status === 'killed' || reason.includes('kill') || reason.includes('cancel')
          ? 'actor_cancelled' : 'actor_closed';
      void deps.closeWorker(targetActorId, closeReason).catch(() => {});
    }
  };
}

export async function bootstrapHostRuntimeAndLifecycle(params: {
  env: NodeJS.ProcessEnv;
  dataDir: string;
  workerId: string;
  eventPrefix: 'runner' | 'node';
  initialPolicy: PolicySnapshot['policy'];
  execdClient: ExecdClient | undefined;
  explicitWorkerLifecycle?: PersistentWorkerLifecycleManager;
  explicitRuntimeRegistry?: RuntimeRegistry;
  emit: (event: Record<string, unknown>) => void;
  onSpontaneousEvent?: (actorId: string, record: unknown) => void;
  getHostState: () => { closed: boolean; store: ReadOnlyLocalStore } | undefined;
}): Promise<{
  workerLifecycle: PersistentWorkerLifecycleManager;
  runtimeRegistry: RuntimeRegistry | undefined;
  onRuntimeAlert: (alert: RuntimeRegistryAlert) => void;
  lastRuntimePolicyReloadFailed: boolean;
}> {
  const { env, dataDir, workerId, eventPrefix, initialPolicy, execdClient, emit } = params;

  const onRuntimeAlert = (alert: RuntimeRegistryAlert) => {
    emit({
      event: `${eventPrefix}.runtime_registry.alert`, ts: alert.ts, runnerId: workerId, pid: process.pid,
      level: alert.level, code: alert.code, message: alert.message,
      ...(alert.runtimeId ? { runtimeId: alert.runtimeId } : {}),
    });
  };

  const workerLifecycle =
    params.explicitWorkerLifecycle ??
    new PersistentWorkerLifecycleManager({
      env,
      usePlatformEnvelopeProbe: env.LEAF_WORKER_ENVELOPE_PROBE === '1',
      ...(execdClient
        ? {
            archiveAndRemoveWorktree: async (req) => {
              const host = params.getHostState();
              if (!req.worktreeRoot || host?.closed) return;
              try { host?.store.actors.get(req.actorId); } catch { return; }
              if (!isActorOwnedManagedWorktree(req.actorId, req.worktreeRoot, { env })) return;
              await execdClient.archiveAndRemoveWorktree({ actorId: req.actorId, worktreePath: req.worktreeRoot, reason: req.reason });
            },
            onWorkerClosed: async (req) => {
              if (params.getHostState()?.closed) return;
              await execdClient.cancelDelegate({ actorId: req.actorId, reason: req.reason, terminal: true }).catch(() => {});
            },
          }
        : {}),
      onSpontaneousEvent: (actorId, record) => {
        const recObj = record && typeof record === 'object' ? (record as Record<string, unknown>) : null;
        const events = Array.isArray(recObj?.events) ? (recObj.events as Array<Record<string, unknown>>) : [];
        emit({
          event: `${eventPrefix}.worker.spontaneous_event`, ts: Date.now(), runnerId: workerId, pid: process.pid, actorId,
          ...(typeof recObj?.frameType === 'string' ? { frameType: recObj.frameType } : {}),
          eventTypes: events.map((e) => (typeof e?.type === 'string' ? e.type : 'unknown')),
        });
        if (params.onSpontaneousEvent) {
          try { params.onSpontaneousEvent(actorId, record); } catch { /* isolate */ }
        }
      },
    });

  let runtimeRegistry = params.explicitRuntimeRegistry;
  let lastRuntimePolicyReloadFailed = false;
  if (!runtimeRegistry) {
    const strictIsolation = env.LEAF_RUNTIME_STRICT_ISOLATION === '1';
    const maxAccountsPerProxy = resolveRunnerMaxAccountsPerProxy(env, initialPolicy.runtimePolicy?.maxAccountsPerProxy);
    const { accepted: parsedRuntimes, quarantined, warnings: isolationWarnings } = loadConfiguredLocalRuntimes(env, {
      strictIsolation, maxAccountsPerProxy,
    });
    const acceptedIds = parsedRuntimes.filter((r) => r.enabled !== false).map((r) => r.id);
    if (isolationWarnings.length > 0) {
      emit({
        event: `${eventPrefix}.runtime_isolation_warning`, code: 'egress_proxy_shared', ts: Date.now(),
        runnerId: workerId, pid: process.pid, level: 'warn', maxAccountsPerProxy, warnings: isolationWarnings, acceptedIds,
      });
    }
    if (quarantined.length > 0) {
      emit({
        event: `${eventPrefix}.runtime_isolation_quarantined`, ts: Date.now(),
        runnerId: workerId, pid: process.pid, level: 'critical', maxAccountsPerProxy, quarantined, acceptedIds,
      });
    }
    if (parsedRuntimes.length > 0) {
      const initialMergedEnv = buildRuntimePolicyEnvOverlay(env, initialPolicy.runtimePolicy);
      const policy = await loadRuntimeSelectorPolicy(initialMergedEnv, {
        onAlert: onRuntimeAlert, policyOverride: initialPolicy.runtimePolicy, workerLifecycle,
      });
      const requestedSelector =
        (initialPolicy.runtimePolicy?.selector ?? env.LEAF_RUNTIME_POLICY ?? 'sticky-hrw').trim().toLowerCase() || 'sticky-hrw';
      if ((initialPolicy.runtimePolicy?.selector || !env.LEAF_RUNTIME_POLICY_MODULE?.trim()) && policy.name !== requestedSelector) {
        lastRuntimePolicyReloadFailed = true;
      }
      runtimeRegistry = new RuntimeRegistry({
        profiles: profilesFromParsedLocalRuntimes(parsedRuntimes), policy, dataDir, maxAccountsPerProxy, env, onAlert: onRuntimeAlert,
      });
    }
  }
  return { workerLifecycle, runtimeRegistry, onRuntimeAlert, lastRuntimePolicyReloadFailed };
}

export function createHostPolicyReloader(deps: {
  env: NodeJS.ProcessEnv;
  eventPrefix: 'runner' | 'node';
  workerId: string;
  policyStore: PolicyStore;
  initialSnap: PolicySnapshot;
  runtimeRegistry: RuntimeRegistry | undefined;
  workerLifecycle: PersistentWorkerLifecycleManager;
  lastRuntimePolicyReloadFailed: boolean;
  emit: (event: Record<string, unknown>) => void;
  onRuntimeAlert: (alert: RuntimeRegistryAlert) => void;
}): () => Promise<HostPolicyRefreshResult> {
  const { env, eventPrefix, workerId, policyStore, runtimeRegistry, workerLifecycle, emit, onRuntimeAlert } = deps;
  let lastRuntimePolicyKey = runtimeSelectorPolicyKey(deps.initialSnap.policy.runtimePolicy);
  let lastPolicyMaxPerProxy = deps.initialSnap.policy.runtimePolicy?.maxAccountsPerProxy;
  let lastScheduleFileSig = statScheduleFileSignature(env, deps.initialSnap.policy.runtimePolicy);
  let lastRuntimePolicyRevision = deps.initialSnap.revision;
  let lastRuntimePolicyReloadFailed = deps.lastRuntimePolicyReloadFailed;
  let policyReloadInFlight = false;

  return async (): Promise<HostPolicyRefreshResult> => {
    const snap = policyStore.getSnapshot();
    if (policyReloadInFlight || !runtimeRegistry) return { snapshot: snap, runtimePolicyReloaded: false };
    policyReloadInFlight = true;
    try {
      const nextMaxPerProxy = snap.policy.runtimePolicy?.maxAccountsPerProxy;
      if (nextMaxPerProxy !== lastPolicyMaxPerProxy) {
        emit({
          event: `${eventPrefix}.policy.restart_required`, ts: Date.now(), runnerId: workerId, pid: process.pid,
          level: 'warn', revision: snap.revision, field: 'runtimePolicy.maxAccountsPerProxy',
          previous: lastPolicyMaxPerProxy ?? null, next: nextMaxPerProxy ?? null, restartRequired: true,
        });
        lastPolicyMaxPerProxy = nextMaxPerProxy;
      }
      const nextKey = runtimeSelectorPolicyKey(snap.policy.runtimePolicy);
      const file = schedulePath(env, snap.policy.runtimePolicy);
      const nextScheduleSig = file ? await fs.promises.stat(file).then(signature, () => 'missing') : 'none';
      const shouldReload =
        nextKey !== lastRuntimePolicyKey || nextScheduleSig !== lastScheduleFileSig ||
        (lastRuntimePolicyReloadFailed && snap.revision !== lastRuntimePolicyRevision);
      if (!shouldReload) return { snapshot: snap, runtimePolicyReloaded: false };

      lastRuntimePolicyKey = nextKey;
      lastScheduleFileSig = nextScheduleSig;
      lastRuntimePolicyRevision = snap.revision;
      try {
        const mergedEnv = buildRuntimePolicyEnvOverlay(env, snap.policy.runtimePolicy);
        const nextPolicy = await loadRuntimeSelectorPolicy(mergedEnv, {
          onAlert: onRuntimeAlert, policyOverride: snap.policy.runtimePolicy, workerLifecycle, throwOnError: true,
        });
        const prevName = runtimeRegistry.policyName;
        runtimeRegistry.setPolicy(nextPolicy);
        lastRuntimePolicyReloadFailed = false;
        emit({
          event: `${eventPrefix}.policy.reloaded`, ts: Date.now(), runnerId: workerId, pid: process.pid,
          revision: snap.revision, field: 'runtimePolicy', previous: prevName, next: runtimeRegistry.policyName,
          ...(snap.policy.runtimePolicy?.scheduleConfigPath
            ? { scheduleConfigPath: snap.policy.runtimePolicy.scheduleConfigPath } : {}),
        });
        return { snapshot: snap, runtimePolicyReloaded: true, previousPolicyName: prevName, nextPolicyName: runtimeRegistry.policyName };
      } catch (err) {
        lastRuntimePolicyReloadFailed = true;
        emit({
          event: `${eventPrefix}.policy.reload_failed`, ts: Date.now(), runnerId: workerId, pid: process.pid,
          level: 'critical', revision: snap.revision, retainedPolicy: runtimeRegistry.policyName,
          error: redactSecrets(err instanceof Error ? err.message : String(err)),
        });
        return { snapshot: snap, runtimePolicyReloaded: false };
      }
    } finally {
      policyReloadInFlight = false;
    }
  };
}

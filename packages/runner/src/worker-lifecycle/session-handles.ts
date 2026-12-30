import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_ROOT_TOKEN_REFRESH_MARGIN_MS } from '../harness-child-env.ts';
import { resolveLocalRuntimeSlotId } from '../local-runtime-env.ts';
import { asObj } from '../runner-primitives.ts';
import {
  canonicalizeWorkerCliFamily,
  createPlatformProcessEnvelopeProbe,
  createPlatformProcessEnvelopeTeardown,
  DEFAULT_DETACHED_CLOSE_TIMEOUT_MS,
  isCodexCliFamily,
  resolveCodexIdleHibernationThresholdMs,
  resolveCodexMaxWarmSessionsPerSlot,
  resolveIdleHibernationThresholdMs,
  resolveMaxWarmSessionsPerSlot,
  waitForCloseBounded,
  type PersistentCliSessionHandle,
  type ProcessEnvelopeProbe,
  type WorktreeArchiveHandler,
} from '../worker-lifecycle-helpers.ts';
import {
  clearProtocolTasksAndSpontaneousTurn,
  DEFAULT_CLOSED_WORKER_RETENTION_MS,
  DEFAULT_MAX_CLOSED_WORKERS,
  ensureWorkerEntry,
  normOptStr,
  recomputeWorkerIdleState,
  type MutableWorkerEntry,
  type PersistentWorkerLifecycleOptions,
  type WorkerEntryInit,
} from '../worker-lifecycle-state.ts';

export interface WorkerLifecycleCore {
  readonly idleHibernationMs: number;
  readonly codexIdleHibernationMs: number;
  readonly maxWarmSessionsPerSlot: number | null;
  readonly codexMaxWarmSessionsPerSlot: number | null;
  readonly closedWorkerRetentionMs: number;
  readonly maxClosedWorkers: number;
  readonly rootTokenRefreshMarginMs: number;
  readonly closeTimeoutMs: number;
  readonly now: () => number;
  readonly processEnvelopeProbe?: ProcessEnvelopeProbe;
  readonly teardownProcessEnvelope?: (actorId: string, pid?: number | null) => Promise<void> | void;
  readonly archiveAndRemoveWorktree?: WorktreeArchiveHandler;
  readonly onWorkerClosed?: PersistentWorkerLifecycleOptions['onWorkerClosed'];
  readonly onSpontaneousEvent?: (actorId: string, record: unknown) => void;
  readonly resolveMissingWorktree?: PersistentWorkerLifecycleOptions['resolveMissingWorktree'];
  readonly observeFrame: (actorId: string, record: unknown) => void;
  readonly workers: Map<string, MutableWorkerEntry>;
  readonly pendingSlotHibernations: WeakSet<MutableWorkerEntry>;
  readonly closingEnvelopeIds: Map<string, string>;
  readonly closingActorCounts: Map<string, number>;
  readonly activeLeaseEpochByActor: Map<string, number | null>;
  readonly lastTurnIdByActor: Map<string, string>;
  readonly lastLeaseEpochByActor: Map<string, number>;
}

export function createWorkerLifecycleCore(
  opts: PersistentWorkerLifecycleOptions,
  observeFrame: (actorId: string, record: unknown) => void,
): WorkerLifecycleCore {
  const idleHibernationMs = resolveIdleHibernationThresholdMs(opts.env, opts.idleHibernationMs);
  const codexIdleHibernationMs = resolveCodexIdleHibernationThresholdMs(opts.env, {
    codexIdleHibernationMs: opts.codexIdleHibernationMs,
    ...(opts.idleHibernationMs !== undefined ? { explicitGlobalIdleMs: idleHibernationMs } : {}),
  });
  const maxWarmSessionsPerSlot = resolveMaxWarmSessionsPerSlot(opts.env, opts.maxWarmSessionsPerSlot);
  const codexMaxWarmSessionsPerSlot = resolveCodexMaxWarmSessionsPerSlot(opts.env, {
    codexMaxWarmSessionsPerSlot: opts.codexMaxWarmSessionsPerSlot,
    globalMaxWarmSessionsPerSlot: maxWarmSessionsPerSlot,
  });
  const closedWorkerRetentionMs =
    typeof opts.closedWorkerRetentionMs === 'number' && Number.isFinite(opts.closedWorkerRetentionMs)
      ? Math.max(0, Math.floor(opts.closedWorkerRetentionMs))
      : DEFAULT_CLOSED_WORKER_RETENTION_MS;
  const maxClosedWorkers =
    typeof opts.maxClosedWorkers === 'number' && Number.isFinite(opts.maxClosedWorkers)
      ? Math.max(0, Math.floor(opts.maxClosedWorkers))
      : DEFAULT_MAX_CLOSED_WORKERS;
  const rootTokenRefreshMarginMs = Math.max(0, opts.rootTokenRefreshMarginMs ?? DEFAULT_ROOT_TOKEN_REFRESH_MARGIN_MS);
  const closeTimeoutMs = Math.max(1, opts.closeTimeoutMs ?? DEFAULT_DETACHED_CLOSE_TIMEOUT_MS);
  const now = opts.now ?? (() => Date.now());
  const workers = new Map<string, MutableWorkerEntry>();
  const closingEnvelopeIds = new Map<string, string>();
  const envelopeIdForActor = (actorId: string) => {
    const h = workers.get(actorId)?.sessionHandle;
    return h?.processEnvelope?.id ?? h?.envelopeId ?? closingEnvelopeIds.get(actorId) ?? undefined;
  };
  const processEnvelopeProbe =
    opts.processEnvelopeProbe ?? (opts.usePlatformEnvelopeProbe ? createPlatformProcessEnvelopeProbe({ envelopeIdForActor, now }) : undefined);
  const teardownProcessEnvelope =
    opts.teardownProcessEnvelope ?? (opts.usePlatformEnvelopeProbe ? createPlatformProcessEnvelopeTeardown({ envelopeIdForActor }) : undefined);

  return {
    idleHibernationMs,
    codexIdleHibernationMs,
    maxWarmSessionsPerSlot,
    codexMaxWarmSessionsPerSlot,
    closedWorkerRetentionMs,
    maxClosedWorkers,
    rootTokenRefreshMarginMs,
    closeTimeoutMs,
    now,
    processEnvelopeProbe,
    teardownProcessEnvelope,
    archiveAndRemoveWorktree: opts.archiveAndRemoveWorktree,
    onWorkerClosed: opts.onWorkerClosed,
    onSpontaneousEvent: opts.onSpontaneousEvent,
    resolveMissingWorktree: opts.resolveMissingWorktree,
    observeFrame,
    workers,
    pendingSlotHibernations: new WeakSet<MutableWorkerEntry>(),
    closingEnvelopeIds,
    closingActorCounts: new Map<string, number>(),
    activeLeaseEpochByActor: new Map<string, number | null>(),
    lastTurnIdByActor: new Map<string, string>(),
    lastLeaseEpochByActor: new Map<string, number>(),
  };
}

export function ensureEntry(core: WorkerLifecycleCore, actorId: string, init?: WorkerEntryInit): MutableWorkerEntry {
  return ensureWorkerEntry(core.workers, actorId, init?.nowMs ?? core.now(), init);
}

export function resolveEntryCliFamily(entry: MutableWorkerEntry): string {
  return canonicalizeWorkerCliFamily(
    entry.sessionHandle?.driverId ?? entry.driverId,
    entry.sessionHandle?.continuationKey ?? entry.continuationKey,
  );
}

export function resolveEntrySlotId(entry: MutableWorkerEntry): string {
  return resolveLocalRuntimeSlotId(resolveEntryCliFamily(entry), entry.sessionHandle?.runtimeId ?? entry.runtimeId);
}

export function getIdleHibernationMsForEntry(core: WorkerLifecycleCore, entry: MutableWorkerEntry): number {
  return isCodexCliFamily(
    entry.sessionHandle?.driverId ?? entry.driverId,
    entry.sessionHandle?.continuationKey ?? entry.continuationKey,
  )
    ? core.codexIdleHibernationMs
    : core.idleHibernationMs;
}

export function getMaxWarmSessionsForEntry(core: WorkerLifecycleCore, entry: MutableWorkerEntry): number | null {
  return isCodexCliFamily(
    entry.sessionHandle?.driverId ?? entry.driverId,
    entry.sessionHandle?.continuationKey ?? entry.continuationKey,
  )
    ? core.codexMaxWarmSessionsPerSlot
    : core.maxWarmSessionsPerSlot;
}

export function clearActorLeaseTracking(core: WorkerLifecycleCore, actorId: string): void {
  core.activeLeaseEpochByActor.delete(actorId);
  core.lastTurnIdByActor.delete(actorId);
  core.lastLeaseEpochByActor.delete(actorId);
}

export function trackPendingClose(entry: MutableWorkerEntry, closePromise: Promise<void> | null): Promise<void> | null {
  if (!closePromise) return entry.pendingClosePromise;
  const prevPending = entry.pendingClosePromise;
  const combined = prevPending ? Promise.allSettled([prevPending, closePromise]).then(() => undefined) : closePromise;
  const tracked = combined.finally(() => {
    if (entry.pendingClosePromise === tracked) entry.pendingClosePromise = null;
  });
  entry.pendingClosePromise = tracked;
  return tracked;
}

export function detachHandle(
  entry: MutableWorkerEntry,
  closeDetached = false,
): { prev: PersistentCliSessionHandle | null; closePromise: Promise<void> | null } {
  const prev = entry.sessionHandle;
  if (entry.unsubscribeHandle) {
    try { entry.unsubscribeHandle(); } catch { /* ignore */ }
    entry.unsubscribeHandle = null;
  }
  entry.sessionHandle = null;
  entry.lastObservedSeq = 0;
  entry.persistedSessionWatermark = null;
  let closePromise: Promise<void> | null = null;
  // Even when `prev.isExited()` is true, `closeProcess()` still owns auxiliary
  // resource cleanup (RunnerCtxProxy UDS, HarnessSessionKernel dispose, persistent home lease).
  // Always invoke and track it in `entry.pendingClosePromise` whenever detaching with close.
  if (closeDetached && prev) {
    try { closePromise = Promise.resolve(prev.closeProcess()).catch(() => {}); } catch { closePromise = Promise.resolve(); }
  }
  return { prev, closePromise: trackPendingClose(entry, closePromise) };
}

export function closeHandleTracked(entry: MutableWorkerEntry, handle: PersistentCliSessionHandle): Promise<void> | null {
  let closePromise: Promise<void> | null = null;
  try {
    closePromise = Promise.resolve(handle.closeProcess()).catch(() => {});
  } catch {
    closePromise = Promise.resolve();
  }
  return trackPendingClose(entry, closePromise);
}

function subscribeToHandle(
  core: WorkerLifecycleCore,
  entry: MutableWorkerEntry,
  handle: PersistentCliSessionHandle,
  afterSeq?: number,
): void {
  if (typeof handle.subscribeRaw !== 'function') return;
  entry.unsubscribeHandle = handle.subscribeRaw((rec) => {
    const recObj = asObj(rec);
    if (!recObj) return;
    if (recObj.kind === 'response' && asObj(recObj.body)?.status === 'exited') {
      const isRootAgent = !Array.isArray(recObj.agentPath) || recObj.agentPath.length === 0;
      if (isRootAgent && entry.sessionHandle === handle) {
        detachHandle(entry, true);
        clearProtocolTasksAndSpontaneousTurn(entry);
        const ts = core.now();
        entry.updatedAt = ts;
        recomputeWorkerIdleState(entry, ts);
      }
      return;
    }
    if (recObj.kind === 'frame') {
      const wasRunnerTurn = entry.activeTurn && !entry.spontaneousTurnActive;
      core.observeFrame(entry.actorId, recObj);
      if (!wasRunnerTurn && core.onSpontaneousEvent) {
        try { core.onSpontaneousEvent(entry.actorId, recObj); } catch { /* isolate */ }
      }
    }
  }, afterSeq !== undefined ? { afterSeq } : undefined);
}

export function attachHandle(
  core: WorkerLifecycleCore,
  entry: MutableWorkerEntry,
  handle: PersistentCliSessionHandle | null,
  afterSeq?: number,
): void {
  if (!handle || handle.isExited()) {
    const { prev } = detachHandle(entry, true);
    // Ownership handoff invariant — when a caller passes an already-exited handle,
    // `closeProcess()` may still own auxiliary resources (RunnerCtxProxy UDS, HarnessSessionKernel,
    // persistent home lease). `detachHandle(entry, true)` already closed `prev` (even if exited);
    // also close `handle` explicitly when it differs from `prev`.
    if (handle && handle !== prev) {
      closeHandleTracked(entry, handle);
    }
    return;
  }
  if (entry.sessionHandle === handle) {
    if (!entry.unsubscribeHandle && typeof handle.subscribeRaw === 'function') {
      subscribeToHandle(core, entry, handle, afterSeq);
    }
    return;
  }
  detachHandle(entry, true);
  entry.sessionHandle = handle;
  entry.lastObservedSeq = afterSeq ?? 0;
  entry.persistedSessionWatermark = normOptStr(handle.persistedSessionWatermark);
  if (typeof handle.subscribeRaw === 'function') {
    subscribeToHandle(core, entry, handle, afterSeq);
  }
}

export function isStaleTurnGuard(
  core: WorkerLifecycleCore,
  actorId: string,
  entry: MutableWorkerEntry,
  opts?: { readonly turnId?: string; readonly leaseEpoch?: number | null },
): boolean {
  const callerTurnId = typeof opts?.turnId === 'string' && opts.turnId.trim().length > 0 ? opts.turnId.trim() : null;
  const callerLeaseEpoch =
    typeof opts?.leaseEpoch === 'number' && Number.isFinite(opts.leaseEpoch)
      ? Math.floor(opts.leaseEpoch)
      : null;
  if (callerTurnId === null && callerLeaseEpoch === null) return false;
  const currentTurnId =
    entry.activeTurn && !entry.spontaneousTurnActive
      ? entry.activeTurnId
      : (core.lastTurnIdByActor.get(actorId) ?? null);
  const currentEpoch =
    entry.activeTurn && !entry.spontaneousTurnActive
      ? (core.activeLeaseEpochByActor.get(actorId) ?? null)
      : (core.lastLeaseEpochByActor.get(actorId) ?? null);
  if (callerLeaseEpoch !== null && currentEpoch !== null) {
    if (callerLeaseEpoch < currentEpoch) return true;
    if (callerLeaseEpoch > currentEpoch) return false;
  }
  if (callerTurnId && currentTurnId && currentTurnId !== callerTurnId) return true;
  return false;
}

export function attachSessionHandleForActor(
  core: WorkerLifecycleCore,
  actorId: string,
  handle: PersistentCliSessionHandle | null,
  opts?: {
    readonly afterSeq?: number;
    readonly nowMs?: number;
    readonly turnId?: string;
    readonly leaseEpoch?: number | null;
  },
): void {
  const ts = opts?.nowMs ?? core.now();
  const entry = ensureEntry(core, actorId, { nowMs: ts });
  if (entry.state === 'closed') {
    if (handle) closeHandleTracked(entry, handle);
    return;
  }
  if (isStaleTurnGuard(core, actorId, entry, opts)) {
    if (handle && handle !== entry.sessionHandle) {
      closeHandleTracked(entry, handle);
    }
    return;
  }
  attachHandle(core, entry, handle, opts?.afterSeq);
}

export async function evictSessionForActor(
  core: WorkerLifecycleCore,
  actorId: string,
  opts?: {
    readonly preserveSessionId?: boolean;
    readonly nowMs?: number;
    readonly closeTimeoutMs?: number;
    readonly turnId?: string;
    readonly leaseEpoch?: number | null;
  },
): Promise<boolean> {
  const entry = core.workers.get(actorId);
  if (!entry) return false;
  if (isStaleTurnGuard(core, actorId, entry, opts)) return false;
  const ts = opts?.nowMs ?? core.now();
  const { prev, closePromise } = detachHandle(entry, true);
  if (!opts?.preserveSessionId) entry.sessionId = null;
  clearProtocolTasksAndSpontaneousTurn(entry);
  if (closePromise) {
    await waitForCloseBounded(closePromise, opts?.closeTimeoutMs ?? core.closeTimeoutMs);
  }
  if (entry.state !== 'closed' && !isStaleTurnGuard(core, actorId, entry, opts)) {
    entry.updatedAt = ts;
    recomputeWorkerIdleState(entry, ts);
  }
  return Boolean(prev);
}

export function isExistingDirectory(dirPath: string | null | undefined): boolean {
  if (!dirPath) return false;
  try {
    return fs.statSync(path.resolve(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

// Async probes can change worker state while a caller is suspended.
export function isClosed(entry: MutableWorkerEntry): boolean { return entry.state === 'closed'; }
export function isHibernated(entry: MutableWorkerEntry): boolean { return entry.state === 'hibernated'; }

// 4-stage persistent worker lifecycle state machine & dual-signal background-task liveness guard.
// Stage 1 (Turn End): tracks background tasks, ctx waits and process liveness before retaining or hibernating the CLI.
// Stage 2 (Turn Interrupt): aborts only active turn or targeted background task while keeping sessionId + worktree intact.
// Stage 3 (Idle Hibernation & Warm Reuse): gracefully closes idle CLI process after threshold when 0 active turns/tasks/descendants; preserves sessionId + worktree for instant resume.
// Stage 4 (Explicit Close / Archive): only explicit issue/actor close, merge, or cancel authorizes full process teardown + soft-archive worktree destruction.

import fs from 'node:fs';
import path from 'node:path';
import {
  canonicalizeDirectoryPath,
  DEFAULT_ROOT_TOKEN_REFRESH_MARGIN_MS,
} from './harness-child-env.ts';
import { resolveLocalRuntimeSlotId } from './local-runtime-env.ts';
import { clearEmittedCompactHints } from './pi-core/compact.ts';
import { asObj } from './runner-primitives.ts';
import {
  DEFAULT_DETACHED_CLOSE_TIMEOUT_MS, assertWorktreeDestructionAuthorized,
  canonicalizeWorkerCliFamily, createPlatformProcessEnvelopeProbe, createPlatformProcessEnvelopeTeardown,
  evaluateWorkerLiveness, isCodexCliFamily, resolveCodexIdleHibernationThresholdMs,
  resolveCodexMaxWarmSessionsPerSlot, resolveIdleHibernationThresholdMs, resolveMaxWarmSessionsPerSlot,
  waitForCloseBounded,
  type BackgroundTaskKind, type PersistentCliSessionHandle, type ProcessEnvelopeProbe,
  type ProcessEnvelopeProbeResult, type WorkerLifecycleRecord, type WorkerLivenessEvaluation,
  type WorktreeArchiveHandler,
} from './worker-lifecycle-helpers.ts';
import {
  DEFAULT_CLOSED_WORKER_RETENTION_MS, DEFAULT_MAX_CLOSED_WORKERS,
  applyObservedEventToEntry, checkHibernationPreconditions, clearActiveTurn,
  clearProtocolTasksAndSpontaneousTurn, closeDetachedWorkerProcess, ensureWorkerEntry,
  evaluateHandleCompatibility, finalizeClosedWorkerEntry, getLiveBackgroundTaskCount,
  isEntryCompatibleForSession, makeHibernationResult, normOptStr, pruneClosedWorkerEntries,
  recomputeWorkerIdleState, snapshotWorkerEntry, type BeginTurnOptions, type BeginTurnResult,
  type CloseWorkerOptions, type CloseWorkerResult, type EndTurnOptions, type EndTurnResult,
  type HibernationResult, type IdleSweepReport, type InterruptTurnOptions, type InterruptTurnResult,
  type MutableWorkerEntry, type PersistentWorkerLifecycleOptions, type WorkerEntryInit,
} from './worker-lifecycle-state.ts';

export {
  DEFAULT_CODEX_IDLE_HIBERNATION_MS, DEFAULT_CODEX_MAX_WARM_SESSIONS_PER_SLOT,
  DEFAULT_DETACHED_CLOSE_TIMEOUT_MS, DEFAULT_IDLE_HIBERNATION_MS, EXPLICIT_CLOSE_REASONS,
  MIN_IDLE_HIBERNATION_MS, assertWorktreeDestructionAuthorized, canonicalizeWorkerCliFamily,
  computePersistentChildEnvFingerprint,
  createPlatformProcessEnvelopeProbe, createPlatformProcessEnvelopeTeardown, deriveWorkerReuseAxes,
  evaluateWorkerLiveness, extractBackgroundTaskSignals, extractRootTurnSignals, isCodexCliFamily,
  isExplicitCloseReason, resolveCodexIdleHibernationThresholdMs, resolveCodexMaxWarmSessionsPerSlot,
  resolveIdleHibernationThresholdMs, resolveMaxWarmSessionsPerSlot,
  spawnWorkerProcessEnvelope, waitForCloseBounded,
  type BackgroundTaskEntry, type BackgroundTaskKind, type BackgroundTaskSignal,
  type ExplicitCloseReason, type PersistentCliSessionHandle, type ProcessEnvelopeProbe,
  type ProcessEnvelopeProbeResult, type TurnLifecycleSignal, type WorkerContextContinuity,
  type WorkerExecutionState, type WorkerLifecycleRecord,
  type WorkerLifecycleStage, type WorkerLifecycleState, type WorkerLivenessEvaluation,
  type WorkerProcessState, type WorkerReuseAxes,
  type WorktreeArchiveHandler, type WorktreeArchiveRequest,
} from './worker-lifecycle-helpers.ts';

export {
  DEFAULT_CLOSED_WORKER_RETENTION_MS, DEFAULT_MAX_CLOSED_WORKERS,
  type BeginTurnOptions, type BeginTurnResult, type CloseWorkerOptions, type CloseWorkerResult,
  type EndTurnOptions, type EndTurnResult, type HibernationReason, type HibernationResult, type IdleSweepReport,
  type InterruptTurnOptions, type InterruptTurnResult, type PersistentWorkerLifecycleOptions, type SessionRecycleReason,
} from './worker-lifecycle-state.ts';

export class PersistentWorkerLifecycleManager {
  readonly idleHibernationMs: number;
  readonly codexIdleHibernationMs: number;
  readonly maxWarmSessionsPerSlot: number | null;
  readonly codexMaxWarmSessionsPerSlot: number | null;
  readonly closedWorkerRetentionMs: number;
  readonly maxClosedWorkers: number;
  readonly rootTokenRefreshMarginMs: number;
  readonly closeTimeoutMs: number;
  private readonly now: () => number;
  private readonly processEnvelopeProbe?: ProcessEnvelopeProbe;
  private readonly teardownProcessEnvelope?: (actorId: string, pid?: number | null) => Promise<void> | void;
  private readonly archiveAndRemoveWorktree?: WorktreeArchiveHandler;
  private readonly onWorkerClosed?: PersistentWorkerLifecycleOptions['onWorkerClosed'];
  private readonly onSpontaneousEvent?: (actorId: string, record: unknown) => void;
  private readonly resolveMissingWorktree?: PersistentWorkerLifecycleOptions['resolveMissingWorktree'];
  private readonly workers = new Map<string, MutableWorkerEntry>();
  private readonly pendingSlotHibernations = new WeakSet<MutableWorkerEntry>();
  private readonly closingEnvelopeIds = new Map<string, string>();
  private readonly closingActorCounts = new Map<string, number>();
  private readonly activeLeaseEpochByActor = new Map<string, number | null>();
  private readonly lastTurnIdByActor = new Map<string, string>();
  private readonly lastLeaseEpochByActor = new Map<string, number>();

  constructor(opts: PersistentWorkerLifecycleOptions = {}) {
    this.idleHibernationMs = resolveIdleHibernationThresholdMs(opts.env, opts.idleHibernationMs);
    this.codexIdleHibernationMs = resolveCodexIdleHibernationThresholdMs(opts.env, {
      codexIdleHibernationMs: opts.codexIdleHibernationMs,
      ...(opts.idleHibernationMs !== undefined ? { explicitGlobalIdleMs: this.idleHibernationMs } : {}),
    });
    this.maxWarmSessionsPerSlot = resolveMaxWarmSessionsPerSlot(opts.env, opts.maxWarmSessionsPerSlot);
    this.codexMaxWarmSessionsPerSlot = resolveCodexMaxWarmSessionsPerSlot(opts.env, {
      codexMaxWarmSessionsPerSlot: opts.codexMaxWarmSessionsPerSlot,
      globalMaxWarmSessionsPerSlot: this.maxWarmSessionsPerSlot,
    });
    this.closedWorkerRetentionMs =
      typeof opts.closedWorkerRetentionMs === 'number' && Number.isFinite(opts.closedWorkerRetentionMs)
        ? Math.max(0, Math.floor(opts.closedWorkerRetentionMs))
        : DEFAULT_CLOSED_WORKER_RETENTION_MS;
    this.maxClosedWorkers =
      typeof opts.maxClosedWorkers === 'number' && Number.isFinite(opts.maxClosedWorkers)
        ? Math.max(0, Math.floor(opts.maxClosedWorkers))
        : DEFAULT_MAX_CLOSED_WORKERS;
    this.rootTokenRefreshMarginMs = Math.max(0, opts.rootTokenRefreshMarginMs ?? DEFAULT_ROOT_TOKEN_REFRESH_MARGIN_MS);
    this.closeTimeoutMs = Math.max(1, opts.closeTimeoutMs ?? DEFAULT_DETACHED_CLOSE_TIMEOUT_MS);
    this.now = opts.now ?? (() => Date.now());
    const envelopeIdForActor = (actorId: string) => {
      const h = this.workers.get(actorId)?.sessionHandle;
      return h?.processEnvelope?.id ?? h?.envelopeId ?? this.closingEnvelopeIds.get(actorId) ?? undefined;
    };
    this.processEnvelopeProbe =
      opts.processEnvelopeProbe ?? (opts.usePlatformEnvelopeProbe ? createPlatformProcessEnvelopeProbe({ envelopeIdForActor, now: this.now }) : undefined);
    this.teardownProcessEnvelope =
      opts.teardownProcessEnvelope ?? (opts.usePlatformEnvelopeProbe ? createPlatformProcessEnvelopeTeardown({ envelopeIdForActor }) : undefined);
    this.archiveAndRemoveWorktree = opts.archiveAndRemoveWorktree;
    this.onWorkerClosed = opts.onWorkerClosed;
    this.onSpontaneousEvent = opts.onSpontaneousEvent;
    this.resolveMissingWorktree = opts.resolveMissingWorktree;
  }

  private ensureEntry(actorId: string, init?: WorkerEntryInit): MutableWorkerEntry {
    return ensureWorkerEntry(this.workers, actorId, init?.nowMs ?? this.now(), init);
  }

  private resolveEntryCliFamily(entry: MutableWorkerEntry): string {
    return canonicalizeWorkerCliFamily(
      entry.sessionHandle?.driverId ?? entry.driverId,
      entry.sessionHandle?.continuationKey ?? entry.continuationKey,
    );
  }

  private resolveEntrySlotId(entry: MutableWorkerEntry): string {
    return resolveLocalRuntimeSlotId(this.resolveEntryCliFamily(entry), entry.sessionHandle?.runtimeId ?? entry.runtimeId);
  }

  private getIdleHibernationMsForEntry(entry: MutableWorkerEntry): number {
    return isCodexCliFamily(
      entry.sessionHandle?.driverId ?? entry.driverId,
      entry.sessionHandle?.continuationKey ?? entry.continuationKey,
    )
      ? this.codexIdleHibernationMs
      : this.idleHibernationMs;
  }

  private getMaxWarmSessionsForEntry(entry: MutableWorkerEntry): number | null {
    return isCodexCliFamily(
      entry.sessionHandle?.driverId ?? entry.driverId,
      entry.sessionHandle?.continuationKey ?? entry.continuationKey,
    )
      ? this.codexMaxWarmSessionsPerSlot
      : this.maxWarmSessionsPerSlot;
  }

  private trackPendingClose(entry: MutableWorkerEntry, closePromise: Promise<void> | null): Promise<void> | null {
    if (!closePromise) return entry.pendingClosePromise;
    const prevPending = entry.pendingClosePromise;
    const combined = prevPending ? Promise.allSettled([prevPending, closePromise]).then(() => undefined) : closePromise;
    const tracked = combined.finally(() => {
      if (entry.pendingClosePromise === tracked) entry.pendingClosePromise = null;
    });
    entry.pendingClosePromise = tracked;
    return tracked;
  }

  private detachHandle(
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
    return { prev, closePromise: this.trackPendingClose(entry, closePromise) };
  }

  private closeHandleTracked(entry: MutableWorkerEntry, handle: PersistentCliSessionHandle): Promise<void> | null {
    let closePromise: Promise<void> | null = null;
    try {
      closePromise = Promise.resolve(handle.closeProcess()).catch(() => {});
    } catch {
      closePromise = Promise.resolve();
    }
    return this.trackPendingClose(entry, closePromise);
  }

  private attachHandle(entry: MutableWorkerEntry, handle: PersistentCliSessionHandle | null, afterSeq?: number): void {
    if (!handle || handle.isExited()) {
      const { prev } = this.detachHandle(entry, true);
      // Ownership handoff invariant — when a caller passes an already-exited handle,
      // `closeProcess()` may still own auxiliary resources (RunnerCtxProxy UDS, HarnessSessionKernel,
      // persistent home lease). `detachHandle(entry, true)` already closed `prev` (even if exited);
      // also close `handle` explicitly when it differs from `prev`.
      if (handle && handle !== prev) {
        this.closeHandleTracked(entry, handle);
      }
      return;
    }
    if (entry.sessionHandle === handle) {
      if (!entry.unsubscribeHandle && typeof handle.subscribeRaw === 'function') {
        this.subscribeToHandle(entry, handle, afterSeq);
      }
      return;
    }
    this.detachHandle(entry, true);
    entry.sessionHandle = handle;
    entry.lastObservedSeq = afterSeq ?? 0;
    entry.persistedSessionWatermark = normOptStr(handle.persistedSessionWatermark);
    if (typeof handle.subscribeRaw === 'function') {
      this.subscribeToHandle(entry, handle, afterSeq);
    }
  }

  /** Attaches a live session handle early (before turn observer unsubscribes) so no between-turn events are lost. */
  attachSessionHandle(
    actorId: string,
    handle: PersistentCliSessionHandle | null,
    opts?: {
      readonly afterSeq?: number;
      readonly nowMs?: number;
      readonly turnId?: string;
      readonly leaseEpoch?: number | null;
    },
  ): void {
    const ts = opts?.nowMs ?? this.now();
    const entry = this.ensureEntry(actorId, { nowMs: ts });
    if (entry.state === 'closed') {
      if (handle) this.closeHandleTracked(entry, handle);
      return;
    }
    if (this.isStaleTurnGuard(actorId, entry, opts)) {
      if (handle && handle !== entry.sessionHandle) {
        this.closeHandleTracked(entry, handle);
      }
      return;
    }
    this.attachHandle(entry, handle, opts?.afterSeq);
  }

  private subscribeToHandle(entry: MutableWorkerEntry, handle: PersistentCliSessionHandle, afterSeq?: number): void {
    if (typeof handle.subscribeRaw !== 'function') return;
    entry.unsubscribeHandle = handle.subscribeRaw((rec) => {
      const recObj = asObj(rec);
      if (!recObj) return;
      if (recObj.kind === 'response' && asObj(recObj.body)?.status === 'exited') {
        const isRootAgent = !Array.isArray(recObj.agentPath) || recObj.agentPath.length === 0;
        if (isRootAgent && entry.sessionHandle === handle) {
          this.detachHandle(entry, true);
          clearProtocolTasksAndSpontaneousTurn(entry);
          const ts = this.now();
          entry.updatedAt = ts;
          recomputeWorkerIdleState(entry, ts);
        }
        return;
      }
      if (recObj.kind === 'frame') {
        const wasRunnerTurn = entry.activeTurn && !entry.spontaneousTurnActive;
        this.observeEvent(entry.actorId, recObj);
        if (!wasRunnerTurn && this.onSpontaneousEvent) {
          try { this.onSpontaneousEvent(entry.actorId, recObj); } catch { /* isolate */ }
        }
      }
    }, afterSeq !== undefined ? { afterSeq } : undefined);
  }

  get(actorId: string): WorkerLifecycleRecord | null {
    const entry = this.workers.get(actorId);
    return entry ? snapshotWorkerEntry(entry) : null;
  }

  list(): WorkerLifecycleRecord[] {
    return [...this.workers.values()].map((e) => snapshotWorkerEntry(e));
  }

  getLiveSessionHandle(actorId: string): PersistentCliSessionHandle | null {
    const entry = this.workers.get(actorId);
    return entry?.sessionHandle && !entry.sessionHandle.isExited() ? entry.sessionHandle : null;
  }

  /** Fast synchronous check for schedulers (e.g. ShiftRotationPolicy) to prevent evicting active/background-waiting workers. */
  isProtectedFromEviction(actorId: string): boolean {
    const entry = this.workers.get(actorId);
    if (!entry || entry.state === 'closed') return false;
    return entry.activeTurn || entry.spontaneousTurnActive || entry.state === 'active_turn' || entry.state === 'waiting_background' ||
      getLiveBackgroundTaskCount(entry) > 0 || entry.lastDescendantPids.length > 0;
  }

  private isStaleTurnGuard(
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
        : (this.lastTurnIdByActor.get(actorId) ?? null);
    const currentEpoch =
      entry.activeTurn && !entry.spontaneousTurnActive
        ? (this.activeLeaseEpochByActor.get(actorId) ?? null)
        : (this.lastLeaseEpochByActor.get(actorId) ?? null);
    if (callerLeaseEpoch !== null && currentEpoch !== null) {
      if (callerLeaseEpoch < currentEpoch) return true;
      if (callerLeaseEpoch > currentEpoch) return false;
    }
    if (callerTurnId && currentTurnId && currentTurnId !== callerTurnId) return true;
    return false;
  }

  /** Disposes any cached persistent CLI process (e.g. after ctx compact or busy-turn recovery) without destroying the worktree. */
  async evictSession(
    actorId: string,
    opts?: {
      readonly preserveSessionId?: boolean;
      readonly nowMs?: number;
      readonly closeTimeoutMs?: number;
      readonly turnId?: string;
      readonly leaseEpoch?: number | null;
    },
  ): Promise<boolean> {
    const entry = this.workers.get(actorId);
    if (!entry) return false;
    if (this.isStaleTurnGuard(actorId, entry, opts)) return false;
    const ts = opts?.nowMs ?? this.now();
    const { prev, closePromise } = this.detachHandle(entry, true);
    if (!opts?.preserveSessionId) entry.sessionId = null;
    clearProtocolTasksAndSpontaneousTurn(entry);
    if (closePromise) {
      await waitForCloseBounded(closePromise, opts?.closeTimeoutMs ?? this.closeTimeoutMs);
    }
    if (entry.state !== 'closed' && !this.isStaleTurnGuard(actorId, entry, opts)) {
      entry.updatedAt = ts;
      recomputeWorkerIdleState(entry, ts);
    }
    return Boolean(prev);
  }

  hasWorktreeArchiveHandler(): boolean {
    return Boolean(this.archiveAndRemoveWorktree);
  }

  seedWorktreeForClose(actorId: string, worktreeRoot: string, worktreeBranch?: string | null): void {
    const entry = this.ensureEntry(actorId, {
      worktreeRoot,
      ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
      nowMs: this.now(),
    });
    if (!entry.worktreeRoot) entry.worktreeRoot = worktreeRoot;
    if (worktreeBranch !== undefined && !entry.worktreeBranch) entry.worktreeBranch = worktreeBranch;
  }

  /**
   * Evicts any retained persistent CLI session and reclaims in-memory `MutableWorkerEntry`
   * state for a terminal `'exited'` worker (`ctx post --end`) while STRICTLY preserving
   * its git worktree on disk for parent review/merge (never invokes `archiveAndRemoveWorktree`).
   */
  async evictExitedWorker(
    actorId: string,
    opts?: {
      readonly nowMs?: number;
      readonly closeTimeoutMs?: number;
      readonly turnId?: string;
      readonly leaseEpoch?: number | null;
    },
  ): Promise<boolean> {
    clearEmittedCompactHints(actorId);
    const entry = this.workers.get(actorId);
    if (!entry) {
      this.activeLeaseEpochByActor.delete(actorId);
      this.lastTurnIdByActor.delete(actorId);
      this.lastLeaseEpochByActor.delete(actorId);
      return false;
    }
    if (entry.state === 'closed') return false;
    if (this.isStaleTurnGuard(actorId, entry, opts)) return false;

    const capturedEnvelopeId = entry.sessionHandle?.processEnvelope?.id ?? entry.sessionHandle?.envelopeId ?? undefined;
    if (capturedEnvelopeId) this.closingEnvelopeIds.set(actorId, capturedEnvelopeId);
    const evictedHandle = await this.evictSession(actorId, {
      preserveSessionId: false,
      nowMs: opts?.nowMs,
      closeTimeoutMs: opts?.closeTimeoutMs,
      turnId: opts?.turnId,
      leaseEpoch: opts?.leaseEpoch,
    });
    try {
      if (this.teardownProcessEnvelope) {
        await Promise.resolve(this.teardownProcessEnvelope(actorId, null)).catch(() => {});
      }
    } finally {
      if (capturedEnvelopeId && this.closingEnvelopeIds.get(actorId) === capturedEnvelopeId) {
        this.closingEnvelopeIds.delete(actorId);
      }
    }

    const dropEntryIfQuiescent = () => {
      if (
        this.workers.get(actorId) === entry &&
        entry.state !== 'closed' &&
        !entry.activeTurn &&
        !entry.spontaneousTurnActive &&
        !entry.sessionHandle &&
        entry.pendingClosePromise === null &&
        (this.closingActorCounts.get(actorId) ?? 0) === 0
      ) {
        clearActiveTurn(entry);
        entry.backgroundTasks.clear();
        entry.lastDescendantPids = [];
        this.workers.delete(actorId);
        this.activeLeaseEpochByActor.delete(actorId);
        this.lastTurnIdByActor.delete(actorId);
        this.lastLeaseEpochByActor.delete(actorId);
      }
    };

    if (
      this.workers.get(actorId) === entry &&
      (entry.state as MutableWorkerEntry['state']) !== 'closed' &&
      !entry.activeTurn
    ) {
      clearActiveTurn(entry);
      entry.backgroundTasks.clear();
      entry.lastDescendantPids = [];
      this.activeLeaseEpochByActor.delete(actorId);
      this.lastTurnIdByActor.delete(actorId);
      this.lastLeaseEpochByActor.delete(actorId);
      if (entry.pendingClosePromise) {
        void entry.pendingClosePromise.finally(dropEntryIfQuiescent);
      } else {
        dropEntryIfQuiescent();
      }
    }
    return evictedHandle || true;
  }

  private isExistingDirectory(dirPath: string | null | undefined): boolean {
    if (!dirPath) return false;
    try {
      return fs.statSync(path.resolve(dirPath)).isDirectory();
    } catch {
      return false;
    }
  }

  /** The caller has acquired a new Kernel turn and re-read the actor. */
  reconcileAcquiredWorker(actorId: string, status: string): void {
    const entry = this.workers.get(actorId);
    if (entry?.state !== 'closed' || (status !== 'running' && status !== 'idle')) return;
    this.workers.delete(actorId);
  }

  beginTurn(actorId: string, opts: BeginTurnOptions): BeginTurnResult {
    const ts = opts.nowMs ?? this.now();
    const entry = this.ensureEntry(actorId, { nowMs: ts });
    if (entry.state === 'closed') {
      throw new Error(`Cannot begin turn for closed worker "${actorId}" (reason=${entry.closeReason})`);
    }
    const resumedFromHibernation = entry.state === 'hibernated';
    let effectiveWorktreeRoot = normOptStr(opts.worktreeRoot) ?? entry.worktreeRoot;
    let effectiveWorktreeBranch =
      opts.worktreeBranch !== undefined ? normOptStr(opts.worktreeBranch) : entry.worktreeBranch;
    let worktreeRebound = false;

    const fallbackWorkDir = normOptStr(opts.fallbackWorkDir);
    const shouldCheckMissingWorktree = Boolean(
      effectiveWorktreeRoot &&
        (opts.verifyWorktreeExists === true || fallbackWorkDir !== null || this.resolveMissingWorktree),
    );
    if (shouldCheckMissingWorktree && effectiveWorktreeRoot && !this.isExistingDirectory(effectiveWorktreeRoot)) {
      const resolved = this.resolveMissingWorktree?.({
        actorId,
        missingWorktreeRoot: effectiveWorktreeRoot,
        worktreeBranch: effectiveWorktreeBranch,
        fallbackWorkDir,
      });
      if (resolved?.worktreeRoot) {
        const canonResolved = canonicalizeDirectoryPath(resolved.worktreeRoot);
        effectiveWorktreeRoot = canonResolved;
        effectiveWorktreeBranch =
          resolved.worktreeBranch !== undefined ? normOptStr(resolved.worktreeBranch) : null;
        worktreeRebound = true;
      } else if (fallbackWorkDir && this.isExistingDirectory(fallbackWorkDir)) {
        effectiveWorktreeRoot = canonicalizeDirectoryPath(fallbackWorkDir);
        effectiveWorktreeBranch = null;
        worktreeRebound = true;
      }
    }

    const effectiveOpts: BeginTurnOptions = {
      ...opts,
      ...(effectiveWorktreeRoot !== null ? { worktreeRoot: effectiveWorktreeRoot } : {}),
      ...(effectiveWorktreeBranch !== null ? { worktreeBranch: effectiveWorktreeBranch } : {}),
    };

    const liveHandle = entry.sessionHandle && !entry.sessionHandle.isExited() ? entry.sessionHandle : null;
    if (liveHandle?.externalSessionId && !entry.sessionId) {
      entry.sessionId = normOptStr(liveHandle.externalSessionId);
    }
    let compat = liveHandle
      ? evaluateHandleCompatibility(
          liveHandle,
          entry.sessionId,
          effectiveOpts,
          ts,
          this.rootTokenRefreshMarginMs,
          entry.persistedSessionWatermark,
        )
      : 'incompatible';
    const slotInvalidated = this.pendingSlotHibernations.delete(entry);
    if (liveHandle && compat === 'compatible') {
      if (slotInvalidated || worktreeRebound || (opts.verifyWorktreeExists === true && !this.isExistingDirectory(liveHandle.worktreeRoot))) {
        compat = 'rescope_preserve_session';
      }
    }
    const reqSid = normOptStr(effectiveOpts.resumeSessionId);
    const entrySid = normOptStr(entry.sessionId);
    const isAuthoritativeSessionSwitch = Boolean(
      effectiveOpts.forceFreshSession !== true &&
      reqSid !== null &&
      reqSid !== entrySid,
    );
    const isCompatible = Boolean(liveHandle && compat === 'compatible');
    const entrySessionCompatible = isAuthoritativeSessionSwitch || isEntryCompatibleForSession(entry, effectiveOpts);
    let detachedClosePromise: Promise<void> | null = entry.pendingClosePromise;
    let clearedForIncompatibility = false;
    if (!isCompatible) {
      detachedClosePromise = this.detachHandle(entry, true).closePromise;
      if (compat === 'session_switched' || (!liveHandle && isAuthoritativeSessionSwitch)) {
        entry.sessionId = reqSid;
      } else if (
        (compat !== 'root_token_refresh' &&
          compat !== 'rescope_preserve_session' &&
          compat !== 'session_watermark_stale' &&
          liveHandle) ||
        !entrySessionCompatible
      ) {
        entry.sessionId = null;
        clearedForIncompatibility = true;
      }
    }
    if (opts.forceFreshSession === true || opts.resumeSessionId === null) {
      entry.sessionId = null;
      clearedForIncompatibility = true;
    }
    if (effectiveWorktreeRoot !== null) entry.worktreeRoot = effectiveWorktreeRoot;
    if (worktreeRebound || opts.worktreeBranch !== undefined) entry.worktreeBranch = effectiveWorktreeBranch;
    if (opts.driverId !== undefined) entry.driverId = opts.driverId;
    if (opts.continuationKey !== undefined) entry.continuationKey = opts.continuationKey;
    if (opts.runtimeId !== undefined) entry.runtimeId = opts.runtimeId;
    if (opts.model !== undefined) entry.model = normOptStr(opts.model);
    if (opts.compactBoundary !== undefined) entry.compactBoundary = normOptStr(opts.compactBoundary);
    if (typeof opts.compactSeq === 'number' && Number.isFinite(opts.compactSeq)) {
      entry.compactSeq = Math.floor(opts.compactSeq);
    } else if (opts.compactSeq === null) {
      entry.compactSeq = null;
    }
    const normalizedResumeSid = normOptStr(opts.resumeSessionId);
    if (!clearedForIncompatibility && normalizedResumeSid && !entry.sessionId) {
      entry.sessionId = normalizedResumeSid;
    }

    entry.turnSeq += 1;
    entry.activeTurn = true;
    entry.spontaneousTurnActive = false;
    entry.activeTurnId = opts.turnId;
    this.lastTurnIdByActor.set(actorId, opts.turnId);
    const normalizedEpoch =
      typeof opts.leaseEpoch === 'number' && Number.isFinite(opts.leaseEpoch) ? Math.floor(opts.leaseEpoch) : null;
    this.activeLeaseEpochByActor.set(actorId, normalizedEpoch);
    if (normalizedEpoch !== null) this.lastLeaseEpochByActor.set(actorId, normalizedEpoch);
    else this.lastLeaseEpochByActor.delete(actorId);
    entry.state = 'active_turn';
    entry.lastTurnStartedAt = ts;
    entry.idleSinceAt = null;
    entry.updatedAt = ts;

    const effectiveResumeSessionId = clearedForIncompatibility
      ? null
      : (normOptStr(entry.sessionId) ?? normalizedResumeSid ?? null);
    const resumedContextSession = isCompatible || Boolean(effectiveResumeSessionId);

    return {
      record: snapshotWorkerEntry(entry),
      reusedWarmSession: isCompatible,
      reusedLiveProcess: isCompatible,
      resumedContextSession,
      resumedFromHibernation,
      sessionHandle: isCompatible ? liveHandle : null,
      resumeSessionId: effectiveResumeSessionId,
      worktreeRoot: entry.worktreeRoot,
      detachedClosePromise,
      recycledReason: liveHandle ? (compat === 'compatible' ? null : compat) : (worktreeRebound ? 'rescope_preserve_session' : null),
      ...(worktreeRebound ? { worktreeRebound: true } : {}),
    };
  }

  observeEvent(actorId: string, eventOrRecord: unknown, nowMs?: number): WorkerLifecycleRecord {
    const ts = nowMs ?? this.now();
    const entry = this.ensureEntry(actorId, { nowMs: ts });
    if (entry.state !== 'closed') applyObservedEventToEntry(entry, eventOrRecord, ts);
    return snapshotWorkerEntry(entry);
  }

  registerBackgroundTask(
    actorId: string,
    task: { taskId: string; kind?: BackgroundTaskKind; summary?: string; source?: 'protocol' | 'ctx_wait' | 'manual' },
    nowMs?: number,
  ): WorkerLifecycleRecord {
    const ts = nowMs ?? this.now();
    const entry = this.ensureEntry(actorId, { nowMs: ts });
    if (entry.state === 'closed') return snapshotWorkerEntry(entry);
    entry.backgroundTasks.set(task.taskId, {
      taskId: task.taskId, kind: task.kind ?? 'bash', startedAt: ts, source: task.source ?? 'protocol',
      ...(task.summary ? { summary: task.summary } : {}),
    });
    entry.updatedAt = ts;
    recomputeWorkerIdleState(entry, ts);
    return snapshotWorkerEntry(entry);
  }

  completeBackgroundTask(actorId: string, taskId: string, nowMs?: number): WorkerLifecycleRecord | null {
    const entry = this.workers.get(actorId);
    if (!entry) return null;
    const ts = nowMs ?? this.now();
    entry.backgroundTasks.delete(taskId);
    entry.updatedAt = ts;
    recomputeWorkerIdleState(entry, ts);
    return snapshotWorkerEntry(entry);
  }

  registerCtxWait(actorId: string, waitId: string, summary?: string, nowMs?: number): WorkerLifecycleRecord {
    return this.registerBackgroundTask(actorId, { taskId: waitId, kind: 'ctx_wait', source: 'ctx_wait', summary }, nowMs);
  }

  clearCtxWait(actorId: string, waitId: string, nowMs?: number): WorkerLifecycleRecord | null {
    return this.completeBackgroundTask(actorId, waitId, nowMs);
  }

  /** Stage 1 (Turn End): preserves session and worktree while evaluating liveness and pending hibernation. */
  async onTurnEnd(
    actorId: string,
    opts: EndTurnOptions & { readonly leaseEpoch?: number | null } = {},
  ): Promise<EndTurnResult> {
    const ts = opts.nowMs ?? this.now();
    const entry = this.ensureEntry(actorId, { nowMs: ts });
    const entryIdleMs = this.getIdleHibernationMsForEntry(entry);
    if (entry.state === 'closed') {
      const snap = snapshotWorkerEntry(entry);
      return { stage: 'stage1_turn_end', record: snap, liveness: evaluateWorkerLiveness(snap, ts, entryIdleMs), sessionRetained: false, worktreePreserved: true };
    }
    if (this.isStaleTurnGuard(actorId, entry, opts)) {
      if (opts.sessionHandle && opts.sessionHandle !== entry.sessionHandle) {
        this.closeHandleTracked(entry, opts.sessionHandle);
      }
      const snap = snapshotWorkerEntry(entry);
      return { stage: 'stage1_turn_end', record: snap, liveness: evaluateWorkerLiveness(snap, ts, entryIdleMs), sessionRetained: snap.hasLiveProcess, worktreePreserved: true };
    }
    if (opts.sessionHandle !== undefined) {
      if (opts.processExited) {
        const { prev } = this.detachHandle(entry, true);
        if (opts.sessionHandle && opts.sessionHandle !== prev) {
          this.closeHandleTracked(entry, opts.sessionHandle);
        }
      } else {
        this.attachHandle(entry, opts.sessionHandle, opts.afterSeq);
      }
    } else if (opts.processExited || entry.sessionHandle?.isExited()) {
      this.detachHandle(entry, true);
    }
    if (opts.sessionId) entry.sessionId = opts.sessionId;
    else if (entry.sessionHandle?.externalSessionId) entry.sessionId = entry.sessionHandle.externalSessionId;
    if (opts.persistedSessionWatermark !== undefined && entry.sessionHandle && !entry.sessionHandle.isExited()) {
      entry.persistedSessionWatermark = normOptStr(opts.persistedSessionWatermark);
    }

    clearActiveTurn(entry);
    this.activeLeaseEpochByActor.delete(actorId);
    entry.lastTurnEndedAt = ts;
    entry.updatedAt = ts;
    recomputeWorkerIdleState(entry, ts);

    const turnSeqBeforeProbe = entry.turnSeq;
    const handleBeforeProbe = entry.sessionHandle;
    let probeResult: ProcessEnvelopeProbeResult | null = null;
    const hibernateAfterTurn = handleBeforeProbe && entry.state === 'idle_warm' && this.pendingSlotHibernations.has(entry);
    if (hibernateAfterTurn) {
      await this.hibernateIfEligible(actorId, ts);
    } else if (this.processEnvelopeProbe) {
      probeResult = await this.processEnvelopeProbe(actorId, handleBeforeProbe?.pid ?? null);
    }
    if (hibernateAfterTurn || probeResult) {
      // Re-check lifecycle invariants after async probe to prevent stale PIDs / idle transitions
      // from corrupting a concurrently started turn, closed worker, hibernated worker, or swapped handle.
      if (
        isClosed(entry) ||
        entry.state === 'hibernated' ||
        entry.activeTurn ||
        entry.spontaneousTurnActive ||
        entry.turnSeq !== turnSeqBeforeProbe ||
        entry.sessionHandle !== handleBeforeProbe ||
        this.isStaleTurnGuard(actorId, entry, opts)
      ) {
        const snap = snapshotWorkerEntry(entry);
        return {
          stage: 'stage1_turn_end',
          record: snap,
          liveness: evaluateWorkerLiveness(snap, ts, this.getIdleHibernationMsForEntry(entry)),
          sessionRetained: snap.hasLiveProcess,
          worktreePreserved: true,
        };
      }
      if (probeResult) entry.lastDescendantPids = [...probeResult.activeDescendantPids];
      recomputeWorkerIdleState(entry, ts);
    }
    if (entry.sessionHandle && !entry.sessionHandle.isExited() && this.getMaxWarmSessionsForEntry(entry) !== null) {
      await this.enforceSlotWarmCaps({
        runtimeId: this.resolveEntrySlotId(entry),
        cliFamily: this.resolveEntryCliFamily(entry),
        excludeActorId: actorId,
        nowMs: ts,
      });
    }
    const snap = snapshotWorkerEntry(entry);
    const liveness = evaluateWorkerLiveness(snap, ts, this.getIdleHibernationMsForEntry(entry), probeResult);
    return { stage: 'stage1_turn_end', record: snap, liveness, sessionRetained: snap.hasLiveProcess, worktreePreserved: true };
  }

  /**
   * Records the post-commit SQLite session watermark for a retained warm handle once
   * `boundary.commit` succeeds, fencing cross-runner warm reuse on subsequent turns.
   */
  recordCommittedSessionWatermark(
    actorId: string,
    opts: {
      readonly turnId?: string;
      readonly leaseEpoch?: number | null;
      readonly watermark: string | null;
    },
  ): boolean {
    const entry = this.workers.get(actorId);
    if (!entry || entry.state === 'closed' || entry.activeTurn) return false;
    if (this.isStaleTurnGuard(actorId, entry, opts)) return false;
    if (!entry.sessionHandle || entry.sessionHandle.isExited()) return false;
    entry.persistedSessionWatermark = normOptStr(opts.watermark);
    return true;
  }

  /**
   * Atomically advances an idle warm handle's persisted watermark after a proven same-Runner
   * empty claim/release (zero CLI touch, no intervening epoch/messages), using strict CAS on
   * `expectedPreviousWatermark` so cross-process uncommitted releases still trigger eviction.
   */
  advanceIdleEmptyReleaseWatermark(
    actorId: string,
    opts: {
      readonly expectedPreviousWatermark: string;
      readonly nextWatermark: string;
    },
  ): boolean {
    const entry = this.workers.get(actorId);
    if (!entry || entry.state === 'closed' || entry.activeTurn) return false;
    if (!entry.sessionHandle || entry.sessionHandle.isExited()) return false;
    const expectedPrev = normOptStr(opts.expectedPreviousWatermark);
    const nextWm = normOptStr(opts.nextWatermark);
    if (!expectedPrev || !nextWm) return false;
    const currentWm = normOptStr(entry.persistedSessionWatermark) ?? normOptStr(entry.sessionHandle.persistedSessionWatermark);
    if (currentWm !== expectedPrev) return false;
    entry.persistedSessionWatermark = nextWm;
    return true;
  }

  /** Stage 2 (Turn Interrupt): aborts only the active turn or specified background task; preserves sessionId + worktree. */
  async interruptTurn(
    actorId: string,
    opts: InterruptTurnOptions & { readonly turnId?: string; readonly leaseEpoch?: number | null } = {},
  ): Promise<InterruptTurnResult> {
    const ts = opts.nowMs ?? this.now();
    const entry = this.ensureEntry(actorId, { nowMs: ts });
    if (entry.state === 'closed' || this.isStaleTurnGuard(actorId, entry, opts)) {
      return {
        stage: 'stage2_turn_interrupt',
        scope: opts.taskId ? 'background_task' : 'active_turn',
        ...(opts.taskId ? { taskId: opts.taskId } : {}),
        aborted: false,
        sessionPreserved: true,
        worktreePreserved: true,
        record: snapshotWorkerEntry(entry),
      };
    }
    if (opts.taskId) {
      const stopped = opts.stopTask
        ? Boolean(await opts.stopTask(opts.taskId))
        : entry.sessionHandle?.stopTask
          ? Boolean(await entry.sessionHandle.stopTask(opts.taskId))
          : entry.backgroundTasks.has(opts.taskId);
      if (isClosed(entry) || this.isStaleTurnGuard(actorId, entry, opts)) {
        return {
          stage: 'stage2_turn_interrupt', scope: 'background_task', taskId: opts.taskId,
          aborted: false, sessionPreserved: true, worktreePreserved: true, record: snapshotWorkerEntry(entry),
        };
      }
      if (stopped) entry.backgroundTasks.delete(opts.taskId);
      entry.updatedAt = ts;
      recomputeWorkerIdleState(entry, ts);
      return {
        stage: 'stage2_turn_interrupt', scope: 'background_task', taskId: opts.taskId,
        aborted: stopped, sessionPreserved: true, worktreePreserved: true, record: snapshotWorkerEntry(entry),
      };
    }
    const turnSeqBeforeAwait = entry.turnSeq;
    let aborted = false;
    if (opts.abortActiveTurn) { await opts.abortActiveTurn(); aborted = true; }
    else if (entry.sessionHandle && !entry.sessionHandle.isExited()) { await entry.sessionHandle.abortTurn('stop'); aborted = true; }
    else if (entry.activeTurn) aborted = true;

    // Re-verify turn/lease ownership and worker state after async abort so an expired/superseded
    // turn's interrupt completion cannot clear a newer turn's activeTurn / lease epoch / eviction protection.
    if (
      isClosed(entry) ||
      entry.state === 'hibernated' ||
      this.isStaleTurnGuard(actorId, entry, opts) ||
      entry.turnSeq !== turnSeqBeforeAwait
    ) {
      return {
        stage: 'stage2_turn_interrupt',
        scope: 'active_turn',
        aborted,
        sessionPreserved: true,
        worktreePreserved: true,
        record: snapshotWorkerEntry(entry),
      };
    }

    clearActiveTurn(entry);
    this.activeLeaseEpochByActor.delete(actorId);
    entry.lastTurnEndedAt = ts;
    entry.updatedAt = ts;
    recomputeWorkerIdleState(entry, ts);
    return { stage: 'stage2_turn_interrupt', scope: 'active_turn', aborted, sessionPreserved: true, worktreePreserved: true, record: snapshotWorkerEntry(entry) };
  }

  async evaluateLiveness(actorId: string, nowMs?: number): Promise<WorkerLivenessEvaluation | null> {
    const entry = this.workers.get(actorId);
    if (!entry) return null;
    const ts = nowMs ?? this.now();
    const entryIdleMs = this.getIdleHibernationMsForEntry(entry);
    let probeResult: ProcessEnvelopeProbeResult | null = null;
    if (this.processEnvelopeProbe && entry.state !== 'closed' && entry.state !== 'hibernated') {
      const turnSeqBeforeProbe = entry.turnSeq;
      const handleBeforeProbe = entry.sessionHandle;
      probeResult = await this.processEnvelopeProbe(actorId, handleBeforeProbe?.pid ?? null);
      if (
        isClosed(entry) ||
        isHibernated(entry) ||
        entry.turnSeq !== turnSeqBeforeProbe ||
        entry.sessionHandle !== handleBeforeProbe
      ) {
        return evaluateWorkerLiveness(snapshotWorkerEntry(entry), ts, entryIdleMs);
      }
      entry.lastDescendantPids = [...probeResult.activeDescendantPids];
      recomputeWorkerIdleState(entry, ts);
    }
    return evaluateWorkerLiveness(snapshotWorkerEntry(entry), ts, entryIdleMs, probeResult);
  }

  private async hibernateEntryGuarded(
    entry: MutableWorkerEntry,
    ts: number,
    opts: { readonly enforceIdleThreshold: boolean; readonly successReason: 'hibernated' | 'slot_warm_cap' },
  ): Promise<HibernationResult> {
    const initialBlock = checkHibernationPreconditions(entry);
    if (initialBlock) return initialBlock;

    const thresholdMs = this.getIdleHibernationMsForEntry(entry);
    const turnSeqBeforeHibernate = entry.turnSeq;
    const handleBeforeProbe = entry.sessionHandle;
    if (this.processEnvelopeProbe) {
      const probe = await this.processEnvelopeProbe(entry.actorId, handleBeforeProbe?.pid ?? null);
      const postProbeBlock = checkHibernationPreconditions(entry);
      if (postProbeBlock) return postProbeBlock;
      if (entry.sessionHandle !== handleBeforeProbe || entry.turnSeq !== turnSeqBeforeHibernate) {
        return makeHibernationResult(false, 'active_turn', snapshotWorkerEntry(entry));
      }
      entry.lastDescendantPids = [...probe.activeDescendantPids];
      if (probe.activeDescendantPids.length > 0) {
        entry.state = 'waiting_background';
        entry.idleSinceAt = null;
        return makeHibernationResult(false, 'active_descendants', snapshotWorkerEntry(entry));
      }
    }
    if (opts.enforceIdleThreshold) {
      const idleMs = entry.idleSinceAt !== null ? Math.max(0, ts - entry.idleSinceAt) : 0;
      if (idleMs < thresholdMs) {
        return makeHibernationResult(false, 'idle_threshold_not_reached', snapshotWorkerEntry(entry));
      }
    }

    const handle = entry.sessionHandle;
    if (handle?.externalSessionId && !entry.sessionId) entry.sessionId = handle.externalSessionId;
    this.pendingSlotHibernations.delete(entry);
    const { closePromise } = this.detachHandle(entry, true);
    if (closePromise) await waitForCloseBounded(closePromise, this.closeTimeoutMs);
    const postCloseBlock = checkHibernationPreconditions(entry);
    if (postCloseBlock) return postCloseBlock;
    if (entry.sessionHandle !== null || entry.turnSeq !== turnSeqBeforeHibernate) {
      return makeHibernationResult(false, 'active_turn', snapshotWorkerEntry(entry));
    }
    if (entry.lastDescendantPids.length > 0) {
      entry.state = 'waiting_background';
      entry.idleSinceAt = null;
      return makeHibernationResult(false, 'active_descendants', snapshotWorkerEntry(entry));
    }
    if (opts.enforceIdleThreshold) {
      const postCloseIdleMs = entry.idleSinceAt !== null ? Math.max(0, ts - entry.idleSinceAt) : 0;
      if (postCloseIdleMs < thresholdMs) {
        return makeHibernationResult(false, 'idle_threshold_not_reached', snapshotWorkerEntry(entry));
      }
    }
    entry.state = 'hibernated';
    entry.hibernatedAt = ts;
    entry.updatedAt = ts;
    return makeHibernationResult(true, opts.successReason, snapshotWorkerEntry(entry));
  }

  /** Stage 3 (Idle Hibernation): a slot rotation skips only the idle timer, preserving all background-task guards. */
  async hibernateIfEligible(actorId: string, nowMs?: number): Promise<HibernationResult> {
    const entry = this.workers.get(actorId);
    if (!entry) return makeHibernationResult(false, 'not_found', null, false);
    return this.hibernateEntryGuarded(entry, nowMs ?? this.now(), {
      enforceIdleThreshold: !this.pendingSlotHibernations.has(entry),
      successReason: 'hibernated',
    });
  }

  /**
   * Enforces per-slot live warm process limits (e.g. `codex app-server` max 4 per slot) by
   * gracefully hibernating the oldest unprotected `idle_warm` sessions (LRU) while preserving
   * `sessionId` and `worktreeRoot` and never touching active or background-waiting workers.
   */
  async enforceSlotWarmCaps(opts?: {
    readonly runtimeId?: string | null;
    readonly cliFamily?: string | null;
    readonly excludeActorId?: string;
    readonly nowMs?: number;
  }): Promise<string[]> {
    const ts = opts?.nowMs ?? this.now();
    const filterCli = opts?.cliFamily ? canonicalizeWorkerCliFamily(opts.cliFamily, opts.cliFamily) : null;

    const buckets = new Map<string, { cap: number; entries: MutableWorkerEntry[] }>();
    for (const entry of this.workers.values()) {
      if (entry.state === 'closed' || !entry.sessionHandle || entry.sessionHandle.isExited()) continue;
      const cli = this.resolveEntryCliFamily(entry);
      const slot = this.resolveEntrySlotId(entry);
      if (opts?.runtimeId !== undefined && slot !== resolveLocalRuntimeSlotId(cli, opts.runtimeId)) continue;
      if (filterCli !== null && cli !== filterCli) continue;
      const cap = this.getMaxWarmSessionsForEntry(entry);
      if (cap === null) continue;
      const key = `${cli}::${slot}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { cap, entries: [] };
        buckets.set(key, bucket);
      }
      bucket.entries.push(entry);
    }

    const hibernated: string[] = [];
    for (const bucket of buckets.values()) {
      let excess = bucket.entries.length - bucket.cap;
      if (excess <= 0) continue;
      const candidates = bucket.entries
        .filter((e) =>
          e.state === 'idle_warm' &&
          !e.activeTurn &&
          !e.spontaneousTurnActive &&
          getLiveBackgroundTaskCount(e) === 0 &&
          e.lastDescendantPids.length === 0,
        )
        .sort((a, b) => {
          const aExcluded = opts?.excludeActorId && a.actorId === opts.excludeActorId ? 1 : 0;
          const bExcluded = opts?.excludeActorId && b.actorId === opts.excludeActorId ? 1 : 0;
          if (aExcluded !== bExcluded) return aExcluded - bExcluded;
          const aTime = a.idleSinceAt ?? a.lastTurnEndedAt ?? a.updatedAt;
          const bTime = b.idleSinceAt ?? b.lastTurnEndedAt ?? b.updatedAt;
          if (aTime !== bTime) return aTime - bTime;
          return a.actorId.localeCompare(b.actorId);
        });
      for (const candidate of candidates) {
        if (excess <= 0) break;
        if (!candidate.sessionHandle || candidate.sessionHandle.isExited()) continue;
        const res = await this.hibernateEntryGuarded(candidate, ts, {
          enforceIdleThreshold: false,
          successReason: 'slot_warm_cap',
        });
        if (res.hibernated) {
          hibernated.push(candidate.actorId);
          excess -= 1;
        }
      }
    }
    return hibernated;
  }

  /**
   * Gracefully hibernates all unprotected `idle_warm` sessions pinned to `runtimeId` (e.g. after
   * a slot's OAuth refresh token rotates or the slot is quarantined), preserving sessionId & worktree.
   * Mark host turns before awaiting any probe, even if the turn hasn't attached its handle yet.
   */
  async hibernateIdleSlotSessions(
    runtimeId: string,
    opts?: {
      readonly cliFamily?: string | null;
      readonly excludeActorId?: string;
      readonly nowMs?: number;
    },
  ): Promise<string[]> {
    const targetSlot = runtimeId.trim();
    if (!targetSlot) return [];
    const ts = opts?.nowMs ?? this.now();
    const filterCli = opts?.cliFamily ? canonicalizeWorkerCliFamily(opts.cliFamily, opts.cliFamily) : null;
    const pending: Promise<HibernationResult>[] = [];
    for (const entry of this.workers.values()) {
      if (opts?.excludeActorId && entry.actorId === opts.excludeActorId) continue;
      if (entry.state === 'closed' || entry.state === 'hibernated') continue;
      const cli = this.resolveEntryCliFamily(entry);
      if (filterCli !== null && cli !== filterCli) continue;
      const entryRuntimeId = entry.sessionHandle?.runtimeId ?? entry.runtimeId;
      if (resolveLocalRuntimeSlotId(cli, entryRuntimeId) !== targetSlot) continue;
      if (!entryRuntimeId?.trim()) this.pendingSlotHibernations.add(entry);
      if (entry.state !== 'idle_warm' || !entry.sessionHandle || entry.sessionHandle.isExited()) continue;
      pending.push(this.hibernateEntryGuarded(entry, ts, {
        enforceIdleThreshold: false,
        successReason: 'slot_warm_cap',
      }));
    }
    const results = await Promise.all(pending);
    return results.flatMap(res => res.hibernated && res.record ? [res.record.actorId] : []);
  }

  /** Evicts expired or excess closed worker entries so long-running daemons keep bounded memory and O(live) sweeps. */
  pruneClosedWorkers(nowMs?: number, opts?: { readonly excludeActorId?: string }): string[] {
    const pruned = pruneClosedWorkerEntries(this.workers, nowMs ?? this.now(), {
      retentionMs: this.closedWorkerRetentionMs,
      maxClosedWorkers: this.maxClosedWorkers,
      protectedActorIds: this.closingActorCounts,
      excludeActorId: opts?.excludeActorId,
    });
    for (const actorId of pruned) {
      this.activeLeaseEpochByActor.delete(actorId);
      this.lastTurnIdByActor.delete(actorId);
      this.lastLeaseEpochByActor.delete(actorId);
    }
    return pruned;
  }

  async sweepIdleWorkers(nowMs?: number): Promise<IdleSweepReport> {
    const ts = nowMs ?? this.now();
    const prunedClosed = this.pruneClosedWorkers(ts);
    const hibernated: string[] = [], skippedWaitingBackground: string[] = [];
    const skippedActiveTurn: string[] = [], skippedNotExpired: string[] = [], skippedAlreadyHibernated: string[] = [];
    let checked = 0;
    for (const [actorId, entry] of [...this.workers.entries()]) {
      if (entry.state === 'closed') continue;
      checked += 1;
      const res = await this.hibernateIfEligible(actorId, ts);
      if (res.hibernated) hibernated.push(actorId);
      else if (res.reason === 'waiting_background' || res.reason === 'active_descendants') skippedWaitingBackground.push(actorId);
      else if (res.reason === 'active_turn') skippedActiveTurn.push(actorId);
      else if (res.reason === 'idle_threshold_not_reached') skippedNotExpired.push(actorId);
      else if (res.reason === 'already_hibernated') skippedAlreadyHibernated.push(actorId);
    }
    const hibernatedBySlotCap = await this.enforceSlotWarmCaps({ nowMs: ts });
    if (hibernatedBySlotCap.length > 0) {
      const capSet = new Set(hibernatedBySlotCap);
      for (const id of hibernatedBySlotCap) {
        if (!hibernated.includes(id)) hibernated.push(id);
      }
      for (let i = skippedNotExpired.length - 1; i >= 0; i -= 1) {
        if (capSet.has(skippedNotExpired[i]!)) skippedNotExpired.splice(i, 1);
      }
    }
    return {
      checked,
      hibernated,
      skippedWaitingBackground,
      skippedActiveTurn,
      skippedNotExpired,
      skippedAlreadyHibernated,
      ...(hibernatedBySlotCap.length > 0 ? { hibernatedBySlotCap } : {}),
      ...(prunedClosed.length > 0 ? { prunedClosed } : {}),
    };
  }

  /** Clean daemon shutdown: closes all live retained CLI processes without archiving/deleting worktrees. */
  async shutdown(): Promise<void> {
    const closes: Array<Promise<unknown>> = [];
    for (const entry of this.workers.values()) {
      const { prev: handle, closePromise } = this.detachHandle(entry, true);
      closes.push(closeDetachedWorkerProcess(handle, closePromise, this.closeTimeoutMs, {
        actorId: entry.actorId,
        swallowEnvelopeStopError: true,
        handleCloseTracked: true,
      }));
      clearActiveTurn(entry);
      this.activeLeaseEpochByActor.delete(entry.actorId);
      this.lastTurnIdByActor.delete(entry.actorId);
      this.lastLeaseEpochByActor.delete(entry.actorId);
      if (entry.state !== 'closed') { entry.state = 'hibernated'; entry.hibernatedAt = this.now(); }
    }
    await Promise.allSettled(closes);
  }

  /** Stage 4 (Explicit Close / Archive): only explicit close/merge/cancel authorizes process teardown + worktree soft-archive destruction. */
  async closeWorker(actorId: string, opts: CloseWorkerOptions): Promise<CloseWorkerResult> {
    clearEmittedCompactHints(actorId);
    const ts = opts.nowMs ?? this.now();
    const entry = this.ensureEntry(actorId, { nowMs: ts });
    assertWorktreeDestructionAuthorized(entry.state, opts.reason);
    const capturedEnvelopeId = entry.sessionHandle?.processEnvelope?.id ?? entry.sessionHandle?.envelopeId ?? undefined;
    if (capturedEnvelopeId) this.closingEnvelopeIds.set(actorId, capturedEnvelopeId);
    this.closingActorCounts.set(actorId, (this.closingActorCounts.get(actorId) ?? 0) + 1);
    const { prev: handle, closePromise: priorClosePromise } = this.detachHandle(entry, false);
    this.activeLeaseEpochByActor.delete(actorId);
    this.lastTurnIdByActor.delete(actorId);
    this.lastLeaseEpochByActor.delete(actorId);
    finalizeClosedWorkerEntry(entry, opts.reason, ts);
    const closePromise = handle ? this.closeHandleTracked(entry, handle) : priorClosePromise;
    try {
      const processClosed = await closeDetachedWorkerProcess(handle, closePromise, this.closeTimeoutMs, {
        actorId,
        teardownProcessEnvelope: this.teardownProcessEnvelope,
        handleCloseTracked: true,
      });

      let worktreeArchived = false;
      const archiveHandler = opts.archiveAndRemoveWorktree ?? this.archiveAndRemoveWorktree;
      if (this.workers.get(actorId) === entry && archiveHandler && entry.worktreeRoot) {
        await archiveHandler({
          actorId, worktreeRoot: entry.worktreeRoot, worktreeBranch: entry.worktreeBranch, reason: opts.reason, softArchive: true,
        });
        worktreeArchived = true;
      }
      if (this.workers.get(actorId) === entry && !opts.skipOnWorkerClosed && this.onWorkerClosed) {
        await Promise.resolve(this.onWorkerClosed({ actorId, reason: opts.reason })).catch(() => {});
      }
      return { stage: 'stage4_explicit_close', closed: true, reason: opts.reason, processClosed, worktreeArchived, record: snapshotWorkerEntry(entry) };
    } finally {
      if (capturedEnvelopeId && this.closingEnvelopeIds.get(actorId) === capturedEnvelopeId) {
        this.closingEnvelopeIds.delete(actorId);
      }
      const nextCount = (this.closingActorCounts.get(actorId) ?? 1) - 1;
      if (nextCount <= 0) this.closingActorCounts.delete(actorId);
      else this.closingActorCounts.set(actorId, nextCount);
      this.pruneClosedWorkers(ts, {
        excludeActorId: this.maxClosedWorkers > 0 ? actorId : undefined,
      });
    }
  }
}

// Async probes can change worker state while a caller is suspended.
function isClosed(entry: MutableWorkerEntry): boolean { return entry.state === 'closed'; }
function isHibernated(entry: MutableWorkerEntry): boolean { return entry.state === 'hibernated'; }

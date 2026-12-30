// 4-stage persistent worker lifecycle state machine & dual-signal background-task liveness guard.
// Stage 1 (Turn End): tracks background tasks, ctx waits and process liveness before retaining or hibernating the CLI.
// Stage 2 (Turn Interrupt): aborts only active turn or targeted background task while keeping sessionId + worktree intact.
// Stage 3 (Idle Hibernation & Warm Reuse): gracefully closes idle CLI process after threshold when 0 active turns/tasks/descendants; preserves sessionId + worktree for instant resume.
// Stage 4 (Explicit Close / Archive): only explicit issue/actor close, merge, or cancel authorizes full process teardown + soft-archive worktree destruction.

import type {
  BackgroundTaskKind,
  PersistentCliSessionHandle,
  WorkerLifecycleRecord,
  WorkerLivenessEvaluation,
} from './worker-lifecycle-helpers.ts';
import {
  applyObservedEventToEntry,
  getLiveBackgroundTaskCount,
  recomputeWorkerIdleState,
  snapshotWorkerEntry,
  type BeginTurnOptions,
  type BeginTurnResult,
  type CloseWorkerOptions,
  type CloseWorkerResult,
  type EndTurnOptions,
  type EndTurnResult,
  type HibernationResult,
  type IdleSweepReport,
  type InterruptTurnOptions,
  type InterruptTurnResult,
  type PersistentWorkerLifecycleOptions,
} from './worker-lifecycle-state.ts';
import {
  enforceWorkerSlotWarmCaps,
  hibernateIdleSlotSessionsForCore,
  hibernateWorkerIfEligible,
  pruneClosedWorkersForCore,
  sweepIdleWorkersForCore,
} from './worker-lifecycle/hibernation.ts';
import {
  attachSessionHandleForActor,
  createWorkerLifecycleCore,
  ensureEntry,
  evictSessionForActor,
  type WorkerLifecycleCore,
} from './worker-lifecycle/session-handles.ts';
import {
  closeWorkerExplicitForCore,
  evictExitedWorkerForCore,
  shutdownWorkersForCore,
} from './worker-lifecycle/teardown.ts';
import {
  advanceIdleEmptyReleaseWatermarkForActor,
  beginWorkerTurn,
  endWorkerTurn,
  evaluateWorkerEntryLiveness,
  interruptWorkerTurn,
  recordCommittedSessionWatermarkForActor,
} from './worker-lifecycle/turn-stages.ts';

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
  private readonly core: WorkerLifecycleCore;

  constructor(opts: PersistentWorkerLifecycleOptions = {}) {
    this.core = createWorkerLifecycleCore(opts, (actorId, rec) => {
      this.observeEvent(actorId, rec);
    });
    this.idleHibernationMs = this.core.idleHibernationMs;
    this.codexIdleHibernationMs = this.core.codexIdleHibernationMs;
    this.maxWarmSessionsPerSlot = this.core.maxWarmSessionsPerSlot;
    this.codexMaxWarmSessionsPerSlot = this.core.codexMaxWarmSessionsPerSlot;
    this.closedWorkerRetentionMs = this.core.closedWorkerRetentionMs;
    this.maxClosedWorkers = this.core.maxClosedWorkers;
    this.rootTokenRefreshMarginMs = this.core.rootTokenRefreshMarginMs;
    this.closeTimeoutMs = this.core.closeTimeoutMs;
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
    attachSessionHandleForActor(this.core, actorId, handle, opts);
  }

  get(actorId: string): WorkerLifecycleRecord | null {
    const entry = this.core.workers.get(actorId);
    return entry ? snapshotWorkerEntry(entry) : null;
  }

  list(): WorkerLifecycleRecord[] {
    return [...this.core.workers.values()].map((e) => snapshotWorkerEntry(e));
  }

  getLiveSessionHandle(actorId: string): PersistentCliSessionHandle | null {
    const entry = this.core.workers.get(actorId);
    return entry?.sessionHandle && !entry.sessionHandle.isExited() ? entry.sessionHandle : null;
  }

  /** Fast synchronous check for schedulers (e.g. ShiftRotationPolicy) to prevent evicting active/background-waiting workers. */
  isProtectedFromEviction(actorId: string): boolean {
    const entry = this.core.workers.get(actorId);
    if (!entry || entry.state === 'closed') return false;
    return entry.activeTurn || entry.spontaneousTurnActive || entry.state === 'active_turn' || entry.state === 'waiting_background' ||
      getLiveBackgroundTaskCount(entry) > 0 || entry.lastDescendantPids.length > 0;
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
    return evictSessionForActor(this.core, actorId, opts);
  }

  hasWorktreeArchiveHandler(): boolean {
    return Boolean(this.core.archiveAndRemoveWorktree);
  }

  seedWorktreeForClose(actorId: string, worktreeRoot: string, worktreeBranch?: string | null): void {
    const entry = ensureEntry(this.core, actorId, {
      worktreeRoot,
      ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
      nowMs: this.core.now(),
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
    return evictExitedWorkerForCore(this.core, actorId, opts);
  }

  /** The caller has acquired a new Kernel turn and re-read the actor. */
  reconcileAcquiredWorker(actorId: string, status: string): void {
    const entry = this.core.workers.get(actorId);
    if (entry?.state !== 'closed' || (status !== 'running' && status !== 'idle')) return;
    this.core.workers.delete(actorId);
  }

  beginTurn(actorId: string, opts: BeginTurnOptions): BeginTurnResult {
    return beginWorkerTurn(this.core, actorId, opts);
  }

  observeEvent(actorId: string, eventOrRecord: unknown, nowMs?: number): WorkerLifecycleRecord {
    const ts = nowMs ?? this.core.now();
    const entry = ensureEntry(this.core, actorId, { nowMs: ts });
    if (entry.state !== 'closed') applyObservedEventToEntry(entry, eventOrRecord, ts);
    return snapshotWorkerEntry(entry);
  }

  registerBackgroundTask(
    actorId: string,
    task: { taskId: string; kind?: BackgroundTaskKind; summary?: string; source?: 'protocol' | 'ctx_wait' | 'manual' },
    nowMs?: number,
  ): WorkerLifecycleRecord {
    const ts = nowMs ?? this.core.now();
    const entry = ensureEntry(this.core, actorId, { nowMs: ts });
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
    const entry = this.core.workers.get(actorId);
    if (!entry) return null;
    const ts = nowMs ?? this.core.now();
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
    return endWorkerTurn(this.core, actorId, opts);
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
    return recordCommittedSessionWatermarkForActor(this.core, actorId, opts);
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
    return advanceIdleEmptyReleaseWatermarkForActor(this.core, actorId, opts);
  }

  /** Stage 2 (Turn Interrupt): aborts only the active turn or specified background task; preserves sessionId + worktree. */
  async interruptTurn(
    actorId: string,
    opts: InterruptTurnOptions & { readonly turnId?: string; readonly leaseEpoch?: number | null } = {},
  ): Promise<InterruptTurnResult> {
    return interruptWorkerTurn(this.core, actorId, opts);
  }

  async evaluateLiveness(actorId: string, nowMs?: number): Promise<WorkerLivenessEvaluation | null> {
    return evaluateWorkerEntryLiveness(this.core, actorId, nowMs);
  }

  /** Stage 3 (Idle Hibernation): a slot rotation skips only the idle timer, preserving all background-task guards. */
  async hibernateIfEligible(actorId: string, nowMs?: number): Promise<HibernationResult> {
    return hibernateWorkerIfEligible(this.core, actorId, nowMs);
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
    return enforceWorkerSlotWarmCaps(this.core, opts);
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
    return hibernateIdleSlotSessionsForCore(this.core, runtimeId, opts);
  }

  /** Evicts expired or excess closed worker entries so long-running daemons keep bounded memory and O(live) sweeps. */
  pruneClosedWorkers(nowMs?: number, opts?: { readonly excludeActorId?: string }): string[] {
    return pruneClosedWorkersForCore(this.core, nowMs, opts);
  }

  async sweepIdleWorkers(nowMs?: number): Promise<IdleSweepReport> {
    return sweepIdleWorkersForCore(this.core, nowMs);
  }

  /** Clean daemon shutdown: closes all live retained CLI processes without archiving/deleting worktrees. */
  async shutdown(): Promise<void> {
    return shutdownWorkersForCore(this.core);
  }

  /** Stage 4 (Explicit Close / Archive): only explicit close/merge/cancel authorizes process teardown + worktree soft-archive destruction. */
  async closeWorker(actorId: string, opts: CloseWorkerOptions): Promise<CloseWorkerResult> {
    return closeWorkerExplicitForCore(this.core, actorId, opts);
  }
}

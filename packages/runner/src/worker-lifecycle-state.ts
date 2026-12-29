// Types, compatibility checks, entry state transitions, and event observation helpers
// for PersistentWorkerLifecycleManager.

import { asObj } from './runner-primitives.ts';
import {
  extractBackgroundTaskSignals,
  extractRootTurnSignals,
  extractSessionIdFromEvent,
  waitForCloseBounded,
  type BackgroundTaskEntry,
  type ExplicitCloseReason,
  type PersistentCliSessionHandle,
  type ProcessEnvelopeProbe,
  type WorkerLifecycleRecord,
  type WorkerLifecycleState,
  type WorkerLivenessEvaluation,
  type WorktreeArchiveHandler,
} from './worker-lifecycle-helpers.ts';

export const DEFAULT_CLOSED_WORKER_RETENTION_MS = 15 * 60_000;
export const DEFAULT_MAX_CLOSED_WORKERS = 64;

export interface PersistentWorkerLifecycleOptions {
  readonly idleHibernationMs?: number; readonly env?: NodeJS.ProcessEnv; readonly now?: () => number;
  readonly codexIdleHibernationMs?: number;
  readonly maxWarmSessionsPerSlot?: number;
  readonly codexMaxWarmSessionsPerSlot?: number;
  readonly closedWorkerRetentionMs?: number;
  readonly maxClosedWorkers?: number;
  readonly rootTokenRefreshMarginMs?: number;
  readonly closeTimeoutMs?: number;
  readonly usePlatformEnvelopeProbe?: boolean;
  readonly processEnvelopeProbe?: ProcessEnvelopeProbe;
  readonly teardownProcessEnvelope?: (actorId: string, pid?: number | null) => Promise<void> | void;
  readonly archiveAndRemoveWorktree?: WorktreeArchiveHandler;
  /** Optional hook invoked after explicit Stage 4 worker close (e.g. notify execd to evict persistent homes). */
  readonly onWorkerClosed?: (req: {
    readonly actorId: string;
    readonly reason: ExplicitCloseReason;
  }) => Promise<void> | void;
  /** Optional sink notified when a retained warm session emits frames during a spontaneous wake turn. */
  readonly onSpontaneousEvent?: (actorId: string, record: unknown) => void;
  /** Optional resolver invoked when an idle worker's worktreeRoot was removed on disk (e.g. after `git worktree remove`). */
  readonly resolveMissingWorktree?: (req: {
    readonly actorId: string;
    readonly missingWorktreeRoot: string;
    readonly worktreeBranch: string | null;
    readonly fallbackWorkDir: string | null;
  }) => { readonly worktreeRoot: string; readonly worktreeBranch?: string | null } | null;
}
export interface BeginTurnOptions {
  readonly turnId: string; readonly driverId?: string | null; readonly continuationKey?: string | null;
  readonly runtimeId?: string | null; readonly worktreeRoot?: string | null;
  readonly worktreeBranch?: string | null; readonly fallbackWorkDir?: string | null;
  readonly verifyWorktreeExists?: boolean; readonly resumeSessionId?: string | null;
  readonly compactBoundary?: string | null; readonly compactSeq?: number | null;
  readonly hasRootToken?: boolean; readonly rootTokenRefreshMarginMs?: number;
  readonly model?: string | null; readonly effort?: string | null;
  readonly goals?: boolean | null; readonly subagents?: boolean | null;
  readonly sandboxMode?: string | null; readonly permissionMode?: string | null;
  readonly envFingerprint?: string | null;
  readonly reauthEpoch?: number | null;
  readonly persistedSessionWatermark?: string | null;
  readonly persistedSessionWatermarkStatus?: 'ok' | 'empty' | 'unverifiable';
  readonly forceFreshSession?: boolean;
  readonly leaseEpoch?: number | null;
  readonly requiresPerTurnLeaseEnv?: boolean;
  readonly nowMs?: number;
}
export type SessionRecycleReason =
  | 'incompatible'
  | 'fresh_session'
  | 'session_switched'
  | 'session_watermark_stale'
  | 'root_token_refresh'
  | 'rescope_preserve_session';
export interface BeginTurnResult {
  readonly record: WorkerLifecycleRecord;
  /** Backwards-compatible alias for `reusedLiveProcess` (whether the live OS CLI process handle was reused). */
  readonly reusedWarmSession: boolean;
  /** Axis 1 (Process reuse): true iff an existing live OS CLI process handle was reused without restart. */
  readonly reusedLiveProcess: boolean;
  /** Axis 2 (Context continuity): true iff an existing session context is continued (live handle OR resumed sessionId after hibernation/rescope). */
  readonly resumedContextSession: boolean;
  readonly resumedFromHibernation: boolean;
  readonly sessionHandle: PersistentCliSessionHandle | null; readonly resumeSessionId: string | null; readonly worktreeRoot: string | null;
  readonly detachedClosePromise?: Promise<void> | null;
  readonly recycledReason?: SessionRecycleReason | null;
  readonly worktreeRebound?: boolean;
}
export interface EndTurnOptions {
  readonly turnId?: string; readonly sessionId?: string | null;
  readonly sessionHandle?: PersistentCliSessionHandle | null; readonly processExited?: boolean;
  readonly persistedSessionWatermark?: string | null;
  readonly afterSeq?: number; readonly nowMs?: number;
}
export interface EndTurnResult {
  readonly stage: 'stage1_turn_end'; readonly record: WorkerLifecycleRecord;
  readonly liveness: WorkerLivenessEvaluation; readonly sessionRetained: boolean; readonly worktreePreserved: true;
}
export interface InterruptTurnOptions {
  readonly reason?: string; readonly taskId?: string;
  readonly abortActiveTurn?: () => Promise<void> | void;
  readonly stopTask?: (taskId: string) => Promise<boolean> | boolean; readonly nowMs?: number;
}
export interface InterruptTurnResult {
  readonly stage: 'stage2_turn_interrupt'; readonly scope: 'active_turn' | 'background_task';
  readonly taskId?: string; readonly aborted: boolean; readonly sessionPreserved: true;
  readonly worktreePreserved: true; readonly record: WorkerLifecycleRecord;
}
export type HibernationReason =
  | 'hibernated' | 'slot_warm_cap' | 'not_found' | 'closed' | 'already_hibernated'
  | 'active_turn' | 'waiting_background' | 'active_descendants' | 'idle_threshold_not_reached';
export interface HibernationResult {
  readonly stage: 'stage3_idle_hibernation'; readonly hibernated: boolean; readonly reason: HibernationReason;
  readonly sessionPreserved: boolean; readonly worktreePreserved: boolean; readonly record: WorkerLifecycleRecord | null;
}
export interface IdleSweepReport {
  readonly checked: number; readonly hibernated: readonly string[]; readonly skippedWaitingBackground: readonly string[];
  readonly skippedActiveTurn: readonly string[]; readonly skippedNotExpired: readonly string[]; readonly skippedAlreadyHibernated: readonly string[];
  readonly hibernatedBySlotCap?: readonly string[];
  readonly prunedClosed?: readonly string[];
}
export interface CloseWorkerOptions {
  readonly reason: ExplicitCloseReason; readonly archiveAndRemoveWorktree?: WorktreeArchiveHandler;
  readonly skipOnWorkerClosed?: boolean; readonly nowMs?: number;
}
export interface CloseWorkerResult {
  readonly stage: 'stage4_explicit_close'; readonly closed: boolean; readonly reason: ExplicitCloseReason;
  readonly processClosed: boolean; readonly worktreeArchived: boolean; readonly record: WorkerLifecycleRecord;
}

export interface MutableWorkerEntry {
  actorId: string; state: WorkerLifecycleState; activeTurn: boolean; activeTurnId: string | null;
  spontaneousTurnActive: boolean;
  turnSeq: number;
  sessionId: string | null; worktreeRoot: string | null; worktreeBranch: string | null;
  compactBoundary: string | null; compactSeq: number | null;
  driverId: string | null; continuationKey: string | null; runtimeId: string | null; model: string | null;
  sessionHandle: PersistentCliSessionHandle | null; unsubscribeHandle: (() => void) | null;
  pendingClosePromise: Promise<void> | null;
  persistedSessionWatermark: string | null;
  lastObservedSeq: number;
  backgroundTasks: Map<string, BackgroundTaskEntry>;
  lastDescendantPids: number[]; lastTurnStartedAt: number | null; lastTurnEndedAt: number | null;
  idleSinceAt: number | null; hibernatedAt: number | null; closedAt: number | null;
  closeReason: ExplicitCloseReason | null; updatedAt: number;
}

export interface WorkerEntryInit {
  sessionId?: string | null; worktreeRoot?: string | null; worktreeBranch?: string | null;
  driverId?: string | null; continuationKey?: string | null; runtimeId?: string | null; nowMs?: number;
}

export function normOptStr(v: string | null | undefined): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

function normOptBool(v: boolean | null | undefined): boolean | null {
  return typeof v === 'boolean' ? v : null;
}

export function evaluateHandleCompatibility(
  handle: PersistentCliSessionHandle,
  entrySessionId: string | null,
  opts: BeginTurnOptions,
  nowMs: number,
  defaultRefreshMarginMs: number,
  entryPersistedSessionWatermark?: string | null,
): 'compatible' | SessionRecycleReason {
  if (opts.forceFreshSession === true || opts.resumeSessionId === null) return 'fresh_session';
  const reqSid = normOptStr(opts.resumeSessionId);
  if (reqSid) {
    const handleSid = normOptStr(handle.externalSessionId) ?? normOptStr(entrySessionId);
    if (reqSid !== handleSid) return 'session_switched';
  }
  if (opts.driverId && handle.driverId !== opts.driverId) return 'incompatible';
  if (opts.continuationKey && handle.continuationKey !== opts.continuationKey) return 'incompatible';
  if (opts.runtimeId !== undefined && handle.runtimeId !== opts.runtimeId) return 'incompatible';
  if (opts.model !== undefined && handle.model !== undefined && normOptStr(handle.model) !== normOptStr(opts.model)) return 'incompatible';
  if (opts.effort !== undefined && handle.effort !== undefined && normOptStr(handle.effort) !== normOptStr(opts.effort)) return 'incompatible';
  if (opts.goals !== undefined && handle.goals !== undefined && normOptBool(handle.goals) !== normOptBool(opts.goals)) return 'incompatible';
  if (opts.subagents !== undefined && handle.subagents !== undefined && normOptBool(handle.subagents) !== normOptBool(opts.subagents)) return 'incompatible';
  if (opts.compactBoundary !== undefined && handle.compactBoundary !== undefined && normOptStr(handle.compactBoundary) !== normOptStr(opts.compactBoundary)) {
    return 'fresh_session';
  }
  if (
    typeof opts.compactSeq === 'number' && Number.isFinite(opts.compactSeq) &&
    typeof handle.compactSeq === 'number' && Number.isFinite(handle.compactSeq) &&
    Math.floor(handle.compactSeq) !== Math.floor(opts.compactSeq)
  ) {
    return 'fresh_session';
  }
  // Multi-runner warm-handle split-brain guard. If another Runner process advanced (or
  // attempted) this actor/session in SQLite since this resident handle's last persisted watermark,
  // OR if the persisted watermark could not be verified (fail-closed on null / 'unverifiable'),
  // recycle the stale OS child process and cold-resume the latest disk session via `--resume`.
  if (opts.persistedSessionWatermarkStatus === 'unverifiable') {
    return 'session_watermark_stale';
  }
  if (opts.persistedSessionWatermark !== undefined) {
    const reqWatermark = normOptStr(opts.persistedSessionWatermark);
    if (reqWatermark === null) {
      return 'session_watermark_stale';
    }
    const handleWatermark = normOptStr(entryPersistedSessionWatermark) ?? normOptStr(handle.persistedSessionWatermark);
    if (handleWatermark !== reqWatermark) {
      return 'session_watermark_stale';
    }
  }
  // Write-scope / sandbox / worktree boundary transitions recycle the OS child process
  // under the new boundaries while preserving entry.sessionId for `--resume <externalSessionId>`.
  const worktreeChanged = Boolean(opts.worktreeRoot && handle.worktreeRoot !== opts.worktreeRoot);
  const sandboxModeChanged =
    opts.sandboxMode !== undefined &&
    handle.sandboxMode !== undefined &&
    normOptStr(handle.sandboxMode) !== normOptStr(opts.sandboxMode);
  const permissionModeChanged =
    opts.permissionMode !== undefined &&
    handle.permissionMode !== undefined &&
    normOptStr(handle.permissionMode) !== normOptStr(opts.permissionMode);
  const envFingerprintChanged =
    !handle.supportsPerTurnEnv &&
    opts.envFingerprint !== undefined &&
    handle.envFingerprint !== undefined &&
    normOptStr(handle.envFingerprint) !== normOptStr(opts.envFingerprint);
  const reauthEpochAdvanced =
    typeof opts.reauthEpoch === 'number' &&
    Number.isFinite(opts.reauthEpoch) &&
    opts.reauthEpoch > 0 &&
    (typeof handle.reauthEpoch !== 'number' || !Number.isFinite(handle.reauthEpoch) || handle.reauthEpoch < opts.reauthEpoch);
  if (worktreeChanged || sandboxModeChanged || permissionModeChanged || envFingerprintChanged || reauthEpochAdvanced) {
    return 'rescope_preserve_session';
  }
  if (opts.hasRootToken !== undefined && handle.hasRootToken !== undefined && Boolean(handle.hasRootToken) !== Boolean(opts.hasRootToken)) {
    return 'root_token_refresh';
  }
  if (
    !handle.supportsPerTurnEnv &&
    !handle.supportsPerTurnLeaseProxy &&
    (opts.requiresPerTurnLeaseEnv === true ||
      (typeof opts.leaseEpoch === 'number' && Number.isInteger(opts.leaseEpoch) && opts.leaseEpoch > 0))
  ) {
    // Never reuse a direct/native warm OS child process that can refresh
    // neither per-turn env (`!setTurnEnv`) nor a host-owned `WorkerCapabilityProxy` lease
    // across turns with a new Kernel execution lease.
    // Recycle the process while preserving external session continuity via `--resume`.
    return 'rescope_preserve_session';
  }
  if (!handle.supportsPerTurnEnv && typeof handle.rootTokenExpiresAtMs === 'number' && Number.isFinite(handle.rootTokenExpiresAtMs)) {
    const marginMs = Math.max(0, opts.rootTokenRefreshMarginMs ?? defaultRefreshMarginMs);
    if (nowMs + marginMs >= handle.rootTokenExpiresAtMs) return 'root_token_refresh';
  }
  return 'compatible';
}

export function isEntryCompatibleForSession(entry: MutableWorkerEntry, opts: BeginTurnOptions): boolean {
  if (opts.forceFreshSession === true || opts.resumeSessionId === null) return false;
  if (opts.driverId && entry.driverId && entry.driverId !== opts.driverId) return false;
  if (opts.continuationKey && entry.continuationKey && entry.continuationKey !== opts.continuationKey) return false;
  if (opts.runtimeId !== undefined && entry.runtimeId !== opts.runtimeId) return false;
  if (opts.model !== undefined && entry.model !== null && normOptStr(entry.model) !== normOptStr(opts.model)) return false;
  if (
    opts.compactBoundary !== undefined &&
    entry.compactBoundary !== null &&
    normOptStr(entry.compactBoundary) !== normOptStr(opts.compactBoundary)
  ) {
    return false;
  }
  if (
    typeof opts.compactSeq === 'number' && Number.isFinite(opts.compactSeq) &&
    entry.compactSeq !== null &&
    Math.floor(entry.compactSeq) !== Math.floor(opts.compactSeq)
  ) {
    return false;
  }
  return true;
}

export function getLiveBackgroundTaskCount(e: MutableWorkerEntry): number {
  const liveSessionBg =
    e.sessionHandle && !e.sessionHandle.isExited() && typeof e.sessionHandle.getActiveBackgroundTasks === 'function'
      ? Math.max(0, Math.floor(e.sessionHandle.getActiveBackgroundTasks()))
      : 0;
  return Math.max(e.backgroundTasks.size, liveSessionBg);
}

export function snapshotWorkerEntry(e: MutableWorkerEntry): WorkerLifecycleRecord {
  const tasks = [...e.backgroundTasks.values()];
  const hasLiveProcess = Boolean(e.sessionHandle && !e.sessionHandle.isExited());
  return {
    actorId: e.actorId, state: e.state, activeTurn: e.activeTurn, activeTurnId: e.activeTurnId,
    sessionId: e.sessionId, worktreeRoot: e.worktreeRoot, worktreeBranch: e.worktreeBranch,
    driverId: e.driverId, continuationKey: e.continuationKey, runtimeId: e.runtimeId,
    hasLiveProcess, processPid: hasLiveProcess ? (e.sessionHandle?.pid ?? null) : null,
    activeBackgroundTasks: getLiveBackgroundTaskCount(e), backgroundTasks: tasks,
    pendingCtxWaits: tasks.filter((t) => t.source === 'ctx_wait').map((t) => t.taskId),
    lastDescendantPids: [...e.lastDescendantPids], lastTurnStartedAt: e.lastTurnStartedAt,
    lastTurnEndedAt: e.lastTurnEndedAt, idleSinceAt: e.idleSinceAt, hibernatedAt: e.hibernatedAt,
    closedAt: e.closedAt, closeReason: e.closeReason, updatedAt: e.updatedAt,
  };
}

export function ensureWorkerEntry(
  workers: Map<string, MutableWorkerEntry>,
  actorId: string,
  ts: number,
  init?: WorkerEntryInit,
): MutableWorkerEntry {
  const existing = workers.get(actorId);
  if (existing) {
    if (init?.sessionId) existing.sessionId = init.sessionId;
    if (init?.worktreeRoot) existing.worktreeRoot = init.worktreeRoot;
    if (init?.worktreeBranch) existing.worktreeBranch = init.worktreeBranch;
    if (init?.driverId !== undefined) existing.driverId = init.driverId;
    if (init?.continuationKey !== undefined) existing.continuationKey = init.continuationKey;
    if (init?.runtimeId !== undefined) existing.runtimeId = init.runtimeId;
    existing.updatedAt = ts;
    return existing;
  }
  const created: MutableWorkerEntry = {
    actorId, state: 'idle_warm', activeTurn: false, activeTurnId: null, spontaneousTurnActive: false, turnSeq: 0,
    sessionId: init?.sessionId ?? null, worktreeRoot: init?.worktreeRoot ?? null, worktreeBranch: init?.worktreeBranch ?? null,
    compactBoundary: null, compactSeq: null,
    driverId: init?.driverId ?? null, continuationKey: init?.continuationKey ?? null, runtimeId: init?.runtimeId ?? null, model: null,
    sessionHandle: null, unsubscribeHandle: null, pendingClosePromise: null, persistedSessionWatermark: null, lastObservedSeq: 0,
    backgroundTasks: new Map(), lastDescendantPids: [],
    lastTurnStartedAt: null, lastTurnEndedAt: null, idleSinceAt: ts,
    hibernatedAt: null, closedAt: null, closeReason: null, updatedAt: ts,
  };
  workers.set(actorId, created);
  return created;
}

export function recomputeWorkerIdleState(entry: MutableWorkerEntry, ts: number): void {
  if (entry.state === 'closed') return;
  if (entry.activeTurn || entry.spontaneousTurnActive) {
    entry.state = 'active_turn';
    entry.idleSinceAt = null;
    return;
  }
  if (getLiveBackgroundTaskCount(entry) > 0 || entry.lastDescendantPids.length > 0) {
    entry.state = 'waiting_background';
    entry.idleSinceAt = null;
    return;
  }
  if (entry.state !== 'hibernated') {
    entry.state = 'idle_warm';
    if (entry.idleSinceAt === null) entry.idleSinceAt = ts;
  }
}

export function clearActiveTurn(entry: MutableWorkerEntry): void {
  entry.activeTurn = false;
  entry.spontaneousTurnActive = false;
  entry.activeTurnId = null;
}

export function clearProtocolTasksAndSpontaneousTurn(entry: MutableWorkerEntry): void {
  for (const [id, task] of entry.backgroundTasks) {
    if (task.source === 'protocol') entry.backgroundTasks.delete(id);
  }
  if (entry.spontaneousTurnActive) clearActiveTurn(entry);
}

export function applyObservedEventToEntry(
  entry: MutableWorkerEntry,
  eventOrRecord: unknown,
  ts: number,
): boolean {
  const recObj = asObj(eventOrRecord);
  if (recObj && recObj.kind === 'frame' && typeof recObj.seq === 'number' && Number.isFinite(recObj.seq)) {
    if (recObj.seq <= entry.lastObservedSeq) return false;
    entry.lastObservedSeq = recObj.seq;
  }

  const sid = extractSessionIdFromEvent(eventOrRecord);
  if (sid) entry.sessionId = sid;
  for (const sig of extractBackgroundTaskSignals(eventOrRecord)) {
    if (sig.action === 'started') {
      entry.backgroundTasks.set(sig.taskId, {
        taskId: sig.taskId, kind: sig.kind, startedAt: ts,
        source: sig.kind === 'ctx_wait' ? 'ctx_wait' : 'protocol',
        ...(sig.summary ? { summary: sig.summary } : {}),
      });
    } else {
      entry.backgroundTasks.delete(sig.taskId);
    }
  }
  for (const turnSig of extractRootTurnSignals(eventOrRecord)) {
    if (turnSig.action === 'started') {
      if (!entry.activeTurn) {
        entry.turnSeq += 1;
        entry.activeTurn = true;
        entry.spontaneousTurnActive = true;
        entry.activeTurnId = turnSig.inputId ?? 'spontaneous';
        entry.lastTurnStartedAt = ts;
        entry.idleSinceAt = null;
      }
    } else if (turnSig.action === 'ended' && entry.spontaneousTurnActive) {
      clearActiveTurn(entry);
      entry.lastTurnEndedAt = ts;
    }
  }
  entry.updatedAt = ts;
  recomputeWorkerIdleState(entry, ts);
  return true;
}

export function makeHibernationResult(
  hibernated: boolean,
  reason: HibernationReason,
  record: WorkerLifecycleRecord | null,
  preserved = true,
): HibernationResult {
  return {
    stage: 'stage3_idle_hibernation',
    hibernated,
    reason,
    sessionPreserved: preserved,
    worktreePreserved: preserved,
    record,
  };
}

export function checkHibernationPreconditions(entry: MutableWorkerEntry): HibernationResult | null {
  if (entry.state === 'closed') return makeHibernationResult(false, 'closed', snapshotWorkerEntry(entry), false);
  if (entry.state === 'hibernated') return makeHibernationResult(false, 'already_hibernated', snapshotWorkerEntry(entry));
  if (entry.activeTurn || entry.spontaneousTurnActive) return makeHibernationResult(false, 'active_turn', snapshotWorkerEntry(entry));
  if (getLiveBackgroundTaskCount(entry) > 0) {
    entry.state = 'waiting_background';
    entry.idleSinceAt = null;
    return makeHibernationResult(false, 'waiting_background', snapshotWorkerEntry(entry));
  }
  return null;
}

export async function closeDetachedWorkerProcess(
  handle: PersistentCliSessionHandle | null,
  closePromise: Promise<void> | null,
  closeTimeoutMs: number,
  opts?: {
    actorId: string;
    teardownProcessEnvelope?: (actorId: string, pid?: number | null) => Promise<void> | void;
    swallowEnvelopeStopError?: boolean;
    /** Set when `handle.closeProcess()` was already initiated and combined into `closePromise`. */
    handleCloseTracked?: boolean;
  },
): Promise<boolean> {
  let processClosed = false;
  if (closePromise) {
    await waitForCloseBounded(closePromise, closeTimeoutMs);
    processClosed = true;
  }
  // Even when `handle.isExited()` is true, `closeProcess()` may still own
  // auxiliary resources (RunnerCtxProxy UDS, HarnessSessionKernel dispose, persistent home lease).
  if (handle && !opts?.handleCloseTracked) {
    await waitForCloseBounded(Promise.resolve(handle.closeProcess()).catch(() => {}), closeTimeoutMs);
    processClosed = true;
  }
  if (handle?.processEnvelope && !handle.processEnvelope.isStopped()) {
    const stopPromise = handle.processEnvelope.stop({ reason: 'explicit-stop' }).then(() => undefined);
    if (opts?.swallowEnvelopeStopError) {
      await waitForCloseBounded(stopPromise.catch(() => {}), closeTimeoutMs);
    } else {
      await stopPromise;
    }
    processClosed = true;
  }
  if (opts?.teardownProcessEnvelope) {
    await opts.teardownProcessEnvelope(opts.actorId, handle?.pid ?? null);
    processClosed = true;
  }
  return processClosed;
}

export function finalizeClosedWorkerEntry(
  entry: MutableWorkerEntry,
  reason: ExplicitCloseReason,
  ts: number,
): void {
  clearActiveTurn(entry);
  entry.backgroundTasks.clear();
  entry.lastDescendantPids = [];
  entry.state = 'closed';
  entry.closedAt = ts;
  entry.closeReason = reason;
  entry.updatedAt = ts;
}

export function pruneClosedWorkerEntries(
  workers: Map<string, MutableWorkerEntry>,
  nowMs: number,
  opts: {
    readonly retentionMs: number;
    readonly maxClosedWorkers: number;
    readonly protectedActorIds?: { has(actorId: string): boolean };
    readonly excludeActorId?: string;
  },
): string[] {
  const retentionMs = Math.max(0, Math.floor(opts.retentionMs));
  const maxClosed = Math.max(0, Math.floor(opts.maxClosedWorkers));
  const pruned: string[] = [];
  const remainingClosed: MutableWorkerEntry[] = [];

  for (const [actorId, entry] of workers.entries()) {
    if (entry.state !== 'closed') continue;
    if (entry.pendingClosePromise !== null) continue;
    if (opts.protectedActorIds?.has(actorId)) continue;
    const closedAt = entry.closedAt ?? entry.updatedAt;
    const ageMs = Math.max(0, nowMs - closedAt);
    const isExcluded = opts.excludeActorId !== undefined && actorId === opts.excludeActorId;
    if (!isExcluded && (retentionMs === 0 || ageMs >= retentionMs)) {
      workers.delete(actorId);
      pruned.push(actorId);
      continue;
    }
    remainingClosed.push(entry);
  }

  if (remainingClosed.length > maxClosed) {
    remainingClosed.sort((a, b) => {
      const aExcl = opts.excludeActorId !== undefined && a.actorId === opts.excludeActorId ? 1 : 0;
      const bExcl = opts.excludeActorId !== undefined && b.actorId === opts.excludeActorId ? 1 : 0;
      if (aExcl !== bExcl) return aExcl - bExcl;
      const aClosed = a.closedAt ?? a.updatedAt;
      const bClosed = b.closedAt ?? b.updatedAt;
      if (aClosed !== bClosed) return aClosed - bClosed;
      return a.actorId.localeCompare(b.actorId);
    });
    const excess = remainingClosed.length - maxClosed;
    for (let i = 0; i < excess; i += 1) {
      const victim = remainingClosed[i]!;
      workers.delete(victim.actorId);
      pruned.push(victim.actorId);
    }
  }

  return pruned;
}

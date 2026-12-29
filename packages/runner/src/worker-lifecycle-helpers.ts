// Pure signal extraction, liveness evaluation, platform envelope probe/teardown factories,
// and shared types for PersistentWorkerLifecycleManager (keeps worker-lifecycle.ts < 600 LOC).

import crypto from 'node:crypto';
import { asObj } from './runner-primitives.ts';
import {
  spawnProcessEnvelope,
  sweepProcessEnvelopeFallback,
  type ProcessEnvelope,
  type ProcessEnvelopeOptions,
} from '../../platform/src/process-envelope.ts';
import {
  listEnvelopeMembers,
  readProcessIdentity,
} from '../../platform/src/index.ts';
import { parseCanonicalCliDriverName } from '../../platform/src/turn-target.ts';

export const DEFAULT_IDLE_HIBERNATION_MS = 45 * 60_000;
export const DEFAULT_CODEX_IDLE_HIBERNATION_MS = 10 * 60_000;
export const DEFAULT_CODEX_MAX_WARM_SESSIONS_PER_SLOT = 4;
export const MIN_IDLE_HIBERNATION_MS = 1_000;
export const DEFAULT_DETACHED_CLOSE_TIMEOUT_MS = 5_000;
export const EXPLICIT_CLOSE_REASONS = [
  'issue_closed', 'issue_merged', 'issue_cancelled', 'actor_closed', 'actor_cancelled',
] as const;

const VOLATILE_PER_TURN_ENV_KEYS = new Set([
  'LEAF_TURN_ID',
  'LEAF_LEASE_EPOCH',
  'LEAF_ROOT_TOKEN',
  'LEAF_ROOT_TOKEN_SECRET',
  'LEAF_CTX_PROXY_SOCK',
  'LEAF_BG_PROXY_SOCK',
  'LEAF_KERNEL_SOCK',
  'LEAF_KERNEL_AUTH_TOKEN',
]);

/**
 * Deterministic digest of process-level env inherited by a persistent CLI child,
 * excluding per-turn lease/proxy keys refreshed out-of-band via `RunnerCtxProxy`.
 */
export function computePersistentChildEnvFingerprint(env: NodeJS.ProcessEnv): string {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (VOLATILE_PER_TURN_ENV_KEYS.has(key)) continue;
    entries.push([key, value]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

export type ExplicitCloseReason = (typeof EXPLICIT_CLOSE_REASONS)[number];
export type WorkerLifecycleState = 'active_turn' | 'waiting_background' | 'idle_warm' | 'hibernated' | 'closed';
export type WorkerLifecycleStage = 'stage1_turn_end' | 'stage2_turn_interrupt' | 'stage3_idle_hibernation' | 'stage4_explicit_close';
export type BackgroundTaskKind = 'bash' | 'subagent' | 'mcp' | 'ctx_wait' | 'other';
export type WorkerExecutionState = 'running' | 'waiting' | 'idle' | 'closed';
export type WorkerProcessState = 'live' | 'hibernated' | 'closed';
export type WorkerContextContinuity = 'resumable' | 'fresh_required';

export interface WorkerReuseAxes {
  readonly execution: WorkerExecutionState;
  readonly process: WorkerProcessState;
  readonly context: WorkerContextContinuity;
}

export interface BackgroundTaskEntry {
  readonly taskId: string; readonly kind: BackgroundTaskKind; readonly startedAt: number;
  readonly source: 'protocol' | 'ctx_wait' | 'manual'; readonly summary?: string;
}
export interface BackgroundTaskSignal {
  readonly action: 'started' | 'ended'; readonly taskId: string; readonly kind: BackgroundTaskKind; readonly summary?: string;
}
export interface TurnLifecycleSignal {
  readonly action: 'started' | 'ended';
  readonly inputId?: string;
  readonly spontaneous?: boolean;
}
export interface ProcessEnvelopeProbeResult {
  readonly alive: boolean; readonly activeDescendantPids: readonly number[]; readonly checkedAt: number;
}
export type ProcessEnvelopeProbe = (actorId: string, pid?: number | null) => Promise<ProcessEnvelopeProbeResult> | ProcessEnvelopeProbeResult;

export interface PersistentCliSessionHandle {
  readonly driverId: string; readonly continuationKey: string; readonly runtimeId: string | null;
  readonly worktreeRoot: string;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly goals?: boolean | null;
  readonly subagents?: boolean | null;
  readonly sandboxMode?: string | null;
  readonly permissionMode?: string | null;
  readonly envFingerprint?: string | null;
  readonly reauthEpoch?: number | null;
  readonly persistedSessionWatermark?: string | null;
  readonly compactBoundary?: string | null;
  readonly compactSeq?: number | null;
  readonly hasRootToken?: boolean;
  readonly rootTokenExpiresAtMs?: number | null;
  readonly supportsPerTurnEnv?: boolean;
  readonly supportsPerTurnLeaseProxy?: boolean;
  readonly leaseProxySocketPath?: string | null;
  readonly emitsTurnStarted?: boolean;
  readonly updateTurnEnv?: (env: NodeJS.ProcessEnv) => void;
  readonly updateTurnLeaseProxy?: (lease: { turnId: string; leaseEpoch?: number } | null) => boolean;
  readonly pid?: number | null; readonly externalSessionId?: string | null;
  readonly envelopeId?: string | null; readonly processEnvelope?: ProcessEnvelope | null;
  readonly session?: unknown;
  isExited(): boolean;
  abortTurn(reason?: 'stop' | 'steer'): Promise<void> | void;
  stopTask?(taskId: string): Promise<boolean> | boolean;
  getActiveBackgroundTasks?(): number;
  subscribeRaw?(observer: (record: unknown) => void, opts?: { readonly afterSeq?: number }): () => void;
  closeProcess(): Promise<void> | void;
}
export interface WorktreeArchiveRequest {
  readonly actorId: string; readonly worktreeRoot: string | null; readonly worktreeBranch: string | null;
  readonly reason: ExplicitCloseReason; readonly softArchive: true;
}
export type WorktreeArchiveHandler = (req: WorktreeArchiveRequest) => Promise<void> | void;

export interface WorkerLifecycleRecord {
  readonly actorId: string; readonly state: WorkerLifecycleState; readonly activeTurn: boolean;
  readonly activeTurnId: string | null; readonly sessionId: string | null;
  readonly worktreeRoot: string | null; readonly worktreeBranch: string | null;
  readonly driverId: string | null; readonly continuationKey: string | null; readonly runtimeId: string | null;
  readonly hasLiveProcess: boolean; readonly processPid: number | null;
  readonly activeBackgroundTasks: number; readonly backgroundTasks: readonly BackgroundTaskEntry[];
  readonly pendingCtxWaits: readonly string[]; readonly lastDescendantPids: readonly number[];
  readonly lastTurnStartedAt: number | null; readonly lastTurnEndedAt: number | null;
  readonly idleSinceAt: number | null; readonly hibernatedAt: number | null;
  readonly closedAt: number | null; readonly closeReason: ExplicitCloseReason | null; readonly updatedAt: number;
}
export interface WorkerLivenessEvaluation {
  readonly actorId: string; readonly state: WorkerLifecycleState; readonly alive: boolean;
  readonly activeTurn: boolean; readonly activeBackgroundTasks: number; readonly protocolBackgroundTasks: number;
  readonly pendingCtxWaits: number; readonly activeDescendantPids: readonly number[];
  readonly awaitingSpontaneousWakeup: boolean; readonly protectedFromEviction: boolean;
  readonly canHibernate: boolean; readonly canDeleteWorktree: boolean;
  readonly idleMs: number; readonly hibernationRemainingMs: number | null;
  readonly reuseAxes: WorkerReuseAxes;
}

const EXPLICIT_CLOSE_SET: ReadonlySet<string> = new Set(EXPLICIT_CLOSE_REASONS);
const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'stopped', 'cancelled', 'canceled', 'killed', 'done', 'error']);

const strField = (obj: Record<string, unknown>, ...keys: readonly string[]): string | null => {
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === 'string' && val.trim().length > 0) return val.trim();
  }
  return null;
};

export function resolveIdleHibernationThresholdMs(env: NodeJS.ProcessEnv = process.env, overrideMs?: number): number {
  if (typeof overrideMs === 'number' && Number.isFinite(overrideMs) && overrideMs >= MIN_IDLE_HIBERNATION_MS) {
    return Math.floor(overrideMs);
  }
  const raw = env.LEAF_WORKER_IDLE_HIBERNATION_MS?.trim();
  if (raw) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= MIN_IDLE_HIBERNATION_MS) return parsed;
  }
  const rawMin = env.LEAF_WORKER_IDLE_HIBERNATION_MINUTES?.trim();
  if (rawMin) {
    const parsedMin = Number.parseFloat(rawMin);
    if (Number.isFinite(parsedMin) && parsedMin > 0) return Math.max(MIN_IDLE_HIBERNATION_MS, Math.floor(parsedMin * 60_000));
  }
  return DEFAULT_IDLE_HIBERNATION_MS;
}

export function canonicalizeWorkerCliFamily(
  driverId?: string | null,
  continuationKey?: string | null,
): string {
  for (const raw of [continuationKey, driverId]) {
    const trimmed = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!trimmed) continue;
    const canonical = parseCanonicalCliDriverName(trimmed);
    if (canonical) return canonical;
    if (
      trimmed === 'codex' ||
      trimmed.startsWith('codex-') ||
      trimmed.startsWith('codex_') ||
      trimmed === 'oar-codex' ||
      trimmed.endsWith('-codex')
    ) {
      return 'codex';
    }
    return trimmed;
  }
  return 'unknown';
}

export function isCodexCliFamily(
  driverId?: string | null,
  continuationKey?: string | null,
): boolean {
  return canonicalizeWorkerCliFamily(driverId, continuationKey) === 'codex';
}

export function resolveCodexIdleHibernationThresholdMs(
  env: NodeJS.ProcessEnv = process.env,
  opts?: {
    readonly codexIdleHibernationMs?: number;
    readonly explicitGlobalIdleMs?: number;
  },
): number {
  if (
    typeof opts?.codexIdleHibernationMs === 'number' &&
    Number.isFinite(opts.codexIdleHibernationMs) &&
    opts.codexIdleHibernationMs >= MIN_IDLE_HIBERNATION_MS
  ) {
    return Math.floor(opts.codexIdleHibernationMs);
  }
  const rawMs = env.LEAF_CODEX_IDLE_HIBERNATION_MS?.trim();
  if (rawMs) {
    const parsed = Number.parseInt(rawMs, 10);
    if (Number.isFinite(parsed) && parsed >= MIN_IDLE_HIBERNATION_MS) return parsed;
  }
  const rawMin = env.LEAF_CODEX_IDLE_HIBERNATION_MINUTES?.trim();
  if (rawMin) {
    const parsedMin = Number.parseFloat(rawMin);
    if (Number.isFinite(parsedMin) && parsedMin > 0) {
      return Math.max(MIN_IDLE_HIBERNATION_MS, Math.floor(parsedMin * 60_000));
    }
  }
  if (opts?.explicitGlobalIdleMs !== undefined) {
    return opts.explicitGlobalIdleMs;
  }
  if (env.LEAF_WORKER_IDLE_HIBERNATION_MS?.trim() || env.LEAF_WORKER_IDLE_HIBERNATION_MINUTES?.trim()) {
    return resolveIdleHibernationThresholdMs(env);
  }
  return DEFAULT_CODEX_IDLE_HIBERNATION_MS;
}

function parseOptionalWarmCapValue(raw: number | string | undefined): number | null | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return Math.max(1, Math.floor(raw));
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return undefined;
  return parsed <= 0 ? null : Math.max(1, parsed);
}

export function resolveMaxWarmSessionsPerSlot(
  env: NodeJS.ProcessEnv = process.env,
  override?: number,
): number | null {
  const fromOverride = parseOptionalWarmCapValue(override);
  if (fromOverride !== undefined) return fromOverride;
  const fromEnv = parseOptionalWarmCapValue(env.LEAF_MAX_WARM_SESSIONS_PER_SLOT);
  if (fromEnv !== undefined) return fromEnv;
  return null;
}

export function resolveCodexMaxWarmSessionsPerSlot(
  env: NodeJS.ProcessEnv = process.env,
  opts?: {
    readonly codexMaxWarmSessionsPerSlot?: number;
    readonly globalMaxWarmSessionsPerSlot?: number | null;
  },
): number | null {
  const fromOverride = parseOptionalWarmCapValue(opts?.codexMaxWarmSessionsPerSlot);
  if (fromOverride !== undefined) return fromOverride;
  const fromEnv = parseOptionalWarmCapValue(env.LEAF_CODEX_MAX_WARM_SESSIONS_PER_SLOT);
  if (fromEnv !== undefined) return fromEnv;
  if (opts?.globalMaxWarmSessionsPerSlot !== undefined && opts.globalMaxWarmSessionsPerSlot !== null) {
    return opts.globalMaxWarmSessionsPerSlot;
  }
  return DEFAULT_CODEX_MAX_WARM_SESSIONS_PER_SLOT;
}

export function isExplicitCloseReason(reason: unknown): reason is ExplicitCloseReason {
  return typeof reason === 'string' && EXPLICIT_CLOSE_SET.has(reason);
}

export function assertWorktreeDestructionAuthorized(state: WorkerLifecycleState, reason: unknown): asserts reason is ExplicitCloseReason {
  if (!isExplicitCloseReason(reason)) {
    throw new Error(`Worktree destruction forbidden during lifecycle state "${state}": reason "${String(reason)}" is not an explicit close/merge/cancel reason`);
  }
}

function inferTaskKind(raw: Record<string, unknown>): BackgroundTaskKind {
  const hint = (strField(raw, 'task_type', 'taskType', 'kind', 'toolName', 'tool_name', 'name') ?? '').toLowerCase();
  if (hint.includes('ctx_wait') || hint === 'wait') return 'ctx_wait';
  if (hint.includes('mcp')) return 'mcp';
  if (hint.includes('subagent') || hint.includes('agent') || hint.includes('delegate')) return 'subagent';
  if (hint.includes('bash') || hint.includes('shell') || hint.includes('command') || hint.includes('exec')) return 'bash';
  return 'other';
}

function extractTaskSignalFromObj(obj: Record<string, unknown>): BackgroundTaskSignal | null {
  const rawType = (strField(obj, 'type', 'frameType', 'event') ?? '').toLowerCase();
  const subtype = (strField(obj, 'subtype', 'status', 'state') ?? '').toLowerCase();
  const taskId = strField(obj, 'task_id', 'taskId', 'wait_id', 'waitId', 'id', 'callId', 'call_id');
  const summary = strField(obj, 'description', 'summary', 'command', 'message') ?? undefined;
  const optSummary = summary ? { summary } : {};

  if (rawType === 'ctx_wait_registered' || subtype === 'ctx_wait_registered') {
    return taskId ? { action: 'started', taskId, kind: 'ctx_wait', ...optSummary } : null;
  }
  if (rawType === 'ctx_wait_resolved' || rawType === 'ctx_wait_cleared' || subtype === 'ctx_wait_resolved') {
    return taskId ? { action: 'ended', taskId, kind: 'ctx_wait', ...optSummary } : null;
  }
  const rawStatus = (strField(obj, 'status', 'state') ?? '').toLowerCase();
  if (rawType === 'task_started' || rawType.endsWith('/task_started') || (rawType === 'system' && subtype === 'task_started')) {
    if (obj.background === false || obj.is_background === false || obj.is_backgrounded === false || !taskId) return null;
    return { action: 'started', taskId, kind: inferTaskKind(obj), ...optSummary };
  }
  if (
    rawType === 'task_ended' || rawType === 'task_completed' || rawType === 'task_failed' || rawType === 'task_stopped' ||
    rawType.endsWith('/task_ended') ||
    (rawType === 'system' && (subtype === 'task_ended' || (subtype === 'task_notification' && (!rawStatus || TERMINAL_TASK_STATUSES.has(rawStatus))))) ||
    (rawType === 'task_notification' && (!rawStatus || TERMINAL_TASK_STATUSES.has(rawStatus))) ||
    (rawType === 'task_updated' && TERMINAL_TASK_STATUSES.has(rawStatus))
  ) {
    return taskId ? { action: 'ended', taskId, kind: inferTaskKind(obj), ...optSummary } : null;
  }
  if (rawType === 'tool_started' || rawType === 'tool_start') {
    const inputObj = asObj(obj.input);
    const rawInput = asObj(inputObj?.raw);
    const isBg = obj.background === true || obj.backgrounded === true || obj.run_in_background === true ||
      inputObj?.run_in_background === true || rawInput?.run_in_background === true;
    const id = strField(obj, 'task_id', 'taskId', 'callId', 'call_id');
    return isBg && id ? { action: 'started', taskId: id, kind: inferTaskKind(obj), ...optSummary } : null;
  }
  if (rawType === 'tool_ended' || rawType === 'tool_end') {
    const outObj = asObj(obj.output);
    const rawOut = asObj(outObj?.raw);
    const bgFlag = obj.backgrounded === true || outObj?.backgrounded === true || rawOut?.backgrounded === true;
    const bgTaskId = (outObj ? strField(outObj, 'task_id', 'taskId') : null) ??
      (rawOut ? strField(rawOut, 'task_id', 'taskId') : null) ?? strField(obj, 'task_id', 'taskId');
    return bgFlag && bgTaskId ? { action: 'started', taskId: bgTaskId, kind: inferTaskKind(obj), ...optSummary } : null;
  }
  return null;
}

/** Extracts zero or more background-task lifecycle signals from a raw harness/OAR frame or runtime event. */
export function extractBackgroundTaskSignals(eventOrRecord: unknown): BackgroundTaskSignal[] {
  const obj = asObj(eventOrRecord);
  if (!obj) return [];
  const signals: BackgroundTaskSignal[] = [];
  const pushUnique = (sig: BackgroundTaskSignal | null) => {
    if (sig && !signals.some((s) => s.taskId === sig.taskId && s.action === sig.action)) signals.push(sig);
  };
  pushUnique(extractTaskSignalFromObj(obj));
  if (obj.kind === 'frame') {
    const nativeObj = asObj(obj.native);
    if (nativeObj) pushUnique(extractTaskSignalFromObj(nativeObj));
    if (Array.isArray(obj.events)) {
      for (const ev of obj.events) {
        const evObj = asObj(ev);
        if (evObj) pushUnique(extractTaskSignalFromObj(evObj));
      }
    }
  }
  return signals;
}

/** Extracts root-scope turn_started / turn_ended signals to protect spontaneous wake turns from hibernation. */
export function extractRootTurnSignals(eventOrRecord: unknown): TurnLifecycleSignal[] {
  const obj = asObj(eventOrRecord);
  if (!obj) return [];
  if (Array.isArray(obj.agentPath) && obj.agentPath.length > 0) return [];
  const out: TurnLifecycleSignal[] = [];
  const inspect = (ev: Record<string, unknown>) => {
    if (ev.type === 'turn_started') {
      out.push({
        action: 'started',
        ...(typeof ev.inputId === 'string' && ev.inputId.trim() ? { inputId: ev.inputId.trim() } : {}),
        ...(ev.spontaneous === true ? { spontaneous: true } : {}),
      });
    } else if (ev.type === 'turn_ended') {
      out.push({ action: 'ended' });
    }
  };
  inspect(obj);
  if (obj.kind === 'frame' && Array.isArray(obj.events)) {
    for (const ev of obj.events) {
      const evObj = asObj(ev);
      if (evObj) inspect(evObj);
    }
  }
  return out;
}

export function extractSessionIdFromEvent(eventOrRecord: unknown): string | null {
  const obj = asObj(eventOrRecord);
  if (!obj) return null;
  if (Array.isArray(obj.agentPath) && obj.agentPath.length > 0) return null;
  if (obj.type === 'session_opened' && typeof obj.externalSessionId === 'string' && obj.externalSessionId.trim()) return obj.externalSessionId.trim();
  if (obj.type === 'session' && typeof obj.sessionId === 'string' && obj.sessionId.trim()) return obj.sessionId.trim();
  if (obj.kind === 'frame' && Array.isArray(obj.events)) {
    for (const ev of obj.events) {
      const sid = extractSessionIdFromEvent(ev);
      if (sid) return sid;
    }
  }
  return null;
}

export function deriveWorkerReuseAxes(
  record: WorkerLifecycleRecord,
  probeResult?: ProcessEnvelopeProbeResult | null,
): WorkerReuseAxes {
  if (record.state === 'closed') {
    return { execution: 'closed', process: 'closed', context: 'fresh_required' };
  }
  const activeDescendantPids = probeResult ? probeResult.activeDescendantPids : record.lastDescendantPids;
  const activeBackgroundTasks = Math.max(record.activeBackgroundTasks, record.backgroundTasks.length);
  const execution: WorkerExecutionState =
    record.activeTurn || record.state === 'active_turn'
      ? 'running'
      : activeBackgroundTasks > 0 || activeDescendantPids.length > 0 || record.state === 'waiting_background'
        ? 'waiting'
        : 'idle';
  const process: WorkerProcessState = record.hasLiveProcess ? 'live' : 'hibernated';
  const context: WorkerContextContinuity =
    record.hasLiveProcess || (typeof record.sessionId === 'string' && record.sessionId.trim().length > 0)
      ? 'resumable'
      : 'fresh_required';
  return { execution, process, context };
}

export function evaluateWorkerLiveness(
  record: WorkerLifecycleRecord,
  nowMs: number,
  idleHibernationMs: number = DEFAULT_IDLE_HIBERNATION_MS,
  probeResult?: ProcessEnvelopeProbeResult | null,
): WorkerLivenessEvaluation {
  const activeDescendantPids = probeResult ? [...probeResult.activeDescendantPids] : [...record.lastDescendantPids];
  const pendingCtxWaits = record.pendingCtxWaits.length;
  const protocolBackgroundTasks = Math.max(
    record.backgroundTasks.filter((t) => t.source !== 'ctx_wait').length,
    Math.max(0, record.activeBackgroundTasks - pendingCtxWaits),
  );
  const activeBackgroundTasks = Math.max(record.activeBackgroundTasks, record.backgroundTasks.length);
  const reuseAxes = deriveWorkerReuseAxes(record, probeResult);
  const base = {
    actorId: record.actorId, activeTurn: false, activeBackgroundTasks: 0, protocolBackgroundTasks: 0,
    pendingCtxWaits: 0, activeDescendantPids: [] as number[], awaitingSpontaneousWakeup: false,
    protectedFromEviction: false, canHibernate: false, canDeleteWorktree: false, idleMs: 0,
    hibernationRemainingMs: null as number | null,
    reuseAxes,
  };
  if (record.state === 'closed') return { ...base, state: 'closed', alive: false, canDeleteWorktree: true };
  if (record.activeTurn) {
    return {
      ...base, state: 'active_turn', alive: true, activeTurn: true, activeBackgroundTasks,
      protocolBackgroundTasks, pendingCtxWaits, activeDescendantPids, protectedFromEviction: true,
    };
  }
  if (activeBackgroundTasks > 0 || activeDescendantPids.length > 0) {
    return {
      ...base, state: 'waiting_background', alive: true,
      activeBackgroundTasks: activeBackgroundTasks > 0 ? activeBackgroundTasks : activeDescendantPids.length,
      protocolBackgroundTasks, pendingCtxWaits, activeDescendantPids,
      awaitingSpontaneousWakeup: true, protectedFromEviction: true,
    };
  }
  const idleMs = record.idleSinceAt !== null ? Math.max(0, nowMs - record.idleSinceAt) : 0;
  if (record.state === 'hibernated') {
    return { ...base, state: 'hibernated', alive: false, idleMs, hibernationRemainingMs: 0 };
  }
  return {
    ...base, state: 'idle_warm', alive: record.hasLiveProcess,
    canHibernate: idleMs >= idleHibernationMs, idleMs, hibernationRemainingMs: Math.max(0, idleHibernationMs - idleMs),
  };
}

/** Creates a cross-platform ProcessEnvelopeProbe backed by @leaf/platform's OS process table probe. */
export function createPlatformProcessEnvelopeProbe(opts: {
  readonly envelopeIdForActor?: (actorId: string) => string | undefined;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
} = {}): ProcessEnvelopeProbe {
  const now = opts.now ?? (() => Date.now());
  return (actorId, pid) => {
    const envelopeId = opts.envelopeIdForActor?.(actorId);
    const rootPid = typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined;
    if (!rootPid && !envelopeId) return { alive: false, activeDescendantPids: [], checkedAt: now() };
    const rootIdent = rootPid ? readProcessIdentity(rootPid, { platform: opts.platform }) : null;
    const members = listEnvelopeMembers({ rootPid, rootPgid: rootIdent?.pgid ?? rootPid, envelopeId, platform: opts.platform });
    const activeDescendantPids = members.targets.map((t) => t.pid).filter((p) => p !== rootPid);
    return {
      alive: Boolean((rootIdent && rootIdent.state !== 'Z') || activeDescendantPids.length > 0),
      activeDescendantPids,
      checkedAt: now(),
    };
  };
}

/** Creates an OS process-envelope teardown handler backed by @leaf/platform's identity-verified sweep. */
export function createPlatformProcessEnvelopeTeardown(opts: {
  readonly envelopeIdForActor?: (actorId: string) => string | undefined;
  readonly graceMs?: number;
  readonly drainTimeoutMs?: number;
  readonly platform?: NodeJS.Platform;
} = {}): (actorId: string, pid?: number | null) => Promise<void> {
  return async (actorId, pid) => {
    const envelopeId = opts.envelopeIdForActor?.(actorId) ?? `worker-${actorId}`;
    const rootPid = typeof pid === 'number' && Number.isInteger(pid) && pid > 0 ? pid : undefined;
    if (!rootPid && !opts.envelopeIdForActor) return;
    const rootIdentity = rootPid ? readProcessIdentity(rootPid, { platform: opts.platform }) : null;
    await sweepProcessEnvelopeFallback({
      envelopeId,
      rootPid,
      rootPgid: rootIdentity?.pgid ?? rootPid,
      rootIdentity,
      reason: 'explicit-stop',
      graceMs: opts.graceMs,
      drainTimeoutMs: opts.drainTimeoutMs,
      platform: opts.platform,
    });
  };
}

/** Spawns a supervised worker process wrapped in @leaf/platform's cross-platform ProcessEnvelope. */
export function spawnWorkerProcessEnvelope(opts: ProcessEnvelopeOptions): ProcessEnvelope {
  return spawnProcessEnvelope(opts);
}

/** Awaits an in-flight detached handle close bounded by timeoutMs and an optional AbortSignal. */
export async function waitForCloseBounded(
  promise: Promise<void> | null | undefined,
  timeoutMs = DEFAULT_DETACHED_CLOSE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<void> {
  if (!promise || signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let removeAbort = (): void => {};
  try {
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(1, timeoutMs));
        timer.unref?.();
      }),
      ...(signal
        ? [new Promise<void>((resolve) => {
            const onAbort = () => resolve();
            signal.addEventListener('abort', onAbort, { once: true });
            removeAbort = () => signal.removeEventListener('abort', onAbort);
          })]
        : []),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    removeAbort();
  }
}

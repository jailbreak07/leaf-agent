// Independent OS child-process leaf-runner wired directly to real @leaf/kernel:
//   - ReadOnlyLocalStore (node:sqlite readOnly:true + local traces/ zstd CAS) -> 0 read IPC.
//   - BoundaryClient over Unix Domain Socket NDJSON -> turn lock, budget.reserve/release, atomic boundary.commit.
//   - pi-core invariant engines: freeze, calls, seal, embed, provider.

import path from 'node:path';
import type { HarnessDriverRegistry, HarnessSandboxMode } from '../../harness/src/index.ts';
import type { AcquireTurnResult, BoundaryMessageInput, BoundaryViewEntryInput } from '../../kernel/src/index.ts';
import {
  isMainModuleUrl,
  RELEASE_CANARY_ACTOR_ID,
  clampSandboxModeWithRolePolicy,
  extractApiModelFromDelegatePrefix,
  inboxRequiredCapabilities,
  isLoopbackBaseUrl,
  isTrustedRoutingInboxRow,
  resolveActorRoleModelPolicy,
  resolveTurnExecutionPlan,
  resolveRuntimeModelFamily,
  resolveCliBillingEnv,
  turnBillingMode,
  validateTaskCwd,
  type PolicyRoleName,
} from '../../platform/src/index.ts';
import { budgetLimits, workspaceBudgetBlockDetail, workspaceTurnReservationId } from '../../store/src/index.ts';
import {
  BoundaryClient, BoundaryStale, getBoundaryCommitInterruptedReason, LiveEventPublisher, ProtocolError,
  resolveLiveTurnIssueId,
} from './boundary-client.ts';
import { normalizeExecutor } from './harness-child-env.ts';
import {
  normalizeAgyEffort, resolveActorRuntimeMode, resolveDelegateExecutionOptions, runAgyCliTurn, runDelegateTurn,
  type ActorRuntimeMode, type AgyCliProcessExecutor, type AnyDelegateExecutor, type DelegateUsage,
  type EngineHaltAlertEvent,
} from './harness-turn-runner.ts';
import { resolveNativeHarnessTarget } from './harness-native-registry.ts';
import { cliCapacity, RuntimeCapacity } from './runtime-capacity.ts';
import { readRuntimeSettings, resolveSettingsFilePath } from './harness-turn-helpers.ts';
import type { TurnFailureSettlementTracker } from './harness-turn-types.ts';
import type { ActorToolExecutor } from './host-turn-env.ts';
import { isReadOnlyReleasePath } from './host-turn-runtime-env.ts';
import { isQuotaOrRateLimitFailure } from './local-runtime-env.ts';
import type { ToolCallSpec, ToolResultRecord } from './pi-core/calls.ts';
import { classifyError, isFatalActorRequestError, isModelPermissionError, isSpendCheckpointFailure, ProviderHttpError } from './pi-core/classify.ts';
import type { EmittableCompactHintLevel } from './pi-core/compact.ts';
import type { ToolDeclaration } from './pi-core/freeze.ts';
import { parseF3AssistantContent } from './pi-core/history-sanitizer.ts';
import type { ModelProvider, ReasoningEffort, StreamEvent } from './pi-core/provider.ts';
import {
  sealOpenBatch, type SealCallStartEvent, type SealStoreAdapter, type SealViewEntry,
} from './pi-core/seal.ts';
import { readRuntimePolicy, resolveActorModel } from './prompt-builder.ts';
import { classifyReleaseTurnOutcome, emitReleaseTurnOutcomeBestEffort } from './release-turn-outcome.ts';
import type { RuntimeRegistry } from './runtime-registry.ts';
import { projectSnapshotForActor, type RuntimeSelectionContext } from './runtime-registry-policies.ts';
import { resolveSafeEmptyReleaseWatermarkAdvance } from './session-watermark.ts';
import type { MidTurnInjectMode } from './step-inbox-drain.ts';
import { ReadOnlyLocalStore, type InboxRecord, type ReadOnlyStoreStats } from './store-ro.ts';
import type { ToolExecutorBridge } from './tools/executor-bridge.ts';
import { discoveryDeadline, selectedDiscoveryProject } from './discovery.ts';
import { startTurnHeartbeat } from './turn-heartbeat.ts';
import {
  DEFAULT_MAX_CONCURRENT_TURN_RELEASES, DEFAULT_RELEASE_RECONCILE_INTERVAL_MS, DEFAULT_RELEASE_RETRY_BACKOFF_MS,
  isTurnReleaseConfirmed, TurnReleaseReconciler, type TurnReleaseObligation, type TurnReleaseOptions,
} from './turn-release-reconciler.ts';
import { priorRetryFromKernelAcquire } from './turn-retry-policy.ts';
import { resolveEffectiveTurnIssueId } from './turn-telemetry.ts';
import type { TurnTimeoutPolicy } from './turn-watchdog.ts';
import type { PersistentWorkerLifecycleManager } from './worker-lifecycle.ts';
import type { ExecdBgListClient } from './world-bg-tasks.ts';
export { isTurnReleaseConfirmed, resolveActorModel };

import { ExecdDisconnectedError, isExecdDisconnectError } from './api-turn-tools.ts';
import { runApiHarnessTurn, type TurnProgress } from './api-turn.ts';
export { formatHydratedUserEntryContent, hydrateTurnContext } from './api-turn-context.ts';
export {
  canAutoReplayExecdDisconnect, DEFAULT_EXECD_RECONNECT_BACKOFF_MS, ExecdDisconnectedError,
  isExecdDisconnectError, isExecdDisconnectMessage, isExecdDisconnectToolOutcome, isNotDispatchedExecdError,
  isNotDispatchedExecdOutcome,
} from './api-turn-tools.ts';

export type CrashHook = 'none' | 'after_peek_before_reserve' | 'after_reserve_before_commit';

export interface RunnerToolExecutor extends Pick<ToolExecutorBridge, 'executeCall'> {
  setExecutionLease?: ActorToolExecutor['setExecutionLease'];
  runtime?: { env?: NodeJS.ProcessEnv };
}

export interface RunnerLoopConfig {
  assignedCapabilities?: readonly string[];
  dbPath: string;
  tracesDir: string;
  socketPath: string;
  actorId: string;
  sessionId: string;
  turnId?: string;
  /** Optional explicit inbox sequence allow-list passed to `turn.acquire`. */
  inboxSeqs?: readonly number[];
  /** Optional dynamic resolver for explicit `turn.acquire` inbox sequence allow-lists (e.g. update-drain relay-only turns). */
  resolveAcquireInboxSeqs?: (actorId: string, now: number) => readonly number[] | undefined;
  /** Optional per-turn model override (e.g. from HostTurnExecutor / remote node dispatch). */
  model?: string;
  /** Optional per-turn worktree / working directory override (e.g. from HostTurnExecutor / remote node dispatch). */
  worktreePath?: string;
  /** Optional injected ModelProvider; defaults to DeterministicMockProvider built from mockSteps/actualCents. */
  provider?: ModelProvider;
  /** Refuse silent DeterministicMockProvider fallback in production local-inline turns when no model/runtime is configured. */
  rejectUnconfiguredMockFallback?: boolean;
  /** Optional real tool executor bridge (bash/read/edit/write/post + traces/ CAS spill). */
  toolExecutor?: RunnerToolExecutor;
  /** The host builds the executor only once the Kernel has assigned the actual batch. */
  createToolExecutor?: (taskCwd?: string) => RunnerToolExecutor;
  /** Optional explicit tool declarations (defaults to BUILTIN_TOOL_DECLARATIONS when toolExecutor is set). */
  tools?: readonly ToolDeclaration[];
  /** Maximum loop steps for real provider turns (overrides mockSteps fallback). */
  maxSteps?: number;
  /** Number of mock steps when using default DeterministicMockProvider. */
  mockSteps?: number;
  /** Budget ceiling reserved synchronously before each model call. */
  reserveCents?: number;
  /** Actual cost billed on step completion (<= reserveCents). */
  actualCents?: number;
  /** Optional delay (ms) inside model generation for concurrency/chaos testing. */
  stepDelayMs?: number;
  /** Optional SIGKILL self-crash point for crash-recovery testing. */
  crashAt?: CrashHook;
  /** Optional 1-based step index where Mock-LLM throws before commit (tests budget.release). */
  simulateLlmErrorAtStep?: number;
  /** Optional initial batch sequence when resuming an existing session. */
  initialBatchSeq?: number;
  /** Optional reused ReadOnlyLocalStore for persistent pool workers (caller owns lifecycle). */
  existingStore?: ReadOnlyLocalStore;
  /** Optional reused connected BoundaryClient for persistent pool workers (caller owns lifecycle). */
  existingClient?: BoundaryClient;
  /** Optional sandboxed ExecdClient / DelegateExecutor for `delegate:<engine>` actors. */
  delegateExecutor?: AnyDelegateExecutor;
  /** Optional execd client for querying live actor background commands into `<world>`. */
  execdClient?: ExecdBgListClient;
  /** Fail closed if a `delegate:<engine>` actor runs without a sandboxed delegateExecutor. */
  requireSandboxedDelegate?: boolean;
  /** Optional callback invoked when a delegate hits `account_fatal` and trips `engine.halt`. */
  onEngineHaltAlert?: (alert: EngineHaltAlertEvent) => void;
  /** Optional explicit context window / compact trigger / settings.json / policy.json overrides. */
  contextWindowTokens?: number;
  compactAtTokens?: number;
  settingsPath?: string;
  policyFilePath?: string;
  /** Optional explicit runtime mode override (`'api'` | `'agy-cli'` | `'codex-cli'` | `'claude-cli'` | `'harness'`); defaults to settings.json / `'api'`. */
  runtimeMode?: ActorRuntimeMode;
  /** Optional explicit reasoningEffort override (`'none'` | `'off'` | `'low'` | `'medium'` | `'high'` | `'xhigh'` | `'max'`); defaults to settings.json / env. */
  reasoningEffort?: ReasoningEffort;
  /** Optional orthogonal sandbox tier forwarded to @leaf/harness drivers. */
  sandboxMode?: HarnessSandboxMode;
  role?: PolicyRoleName | (string & {});
  /** Optional custom process executor & @leaf/harness driver registry for native CLI turns. */
  agyCliExecutor?: AgyCliProcessExecutor;
  harnessRegistry?: HarnessDriverRegistry;
  harnessDriverId?: string;
  runtimeRegistry?: RuntimeRegistry;
  /** Optional 4-stage persistent worker lifecycle manager for warm session retention & background-task guards. */
  workerLifecycle?: PersistentWorkerLifecycleManager;
  /** Optional non-blocking streaming event sink for live text_delta/thinking_delta/tool_call_delta events. */
  onEvent?: (event: StreamEvent) => void;
  /** Optional skills/config path overrides for system prompt assembly. */
  skillsDirs?: readonly string[];
  coreConfigPath?: string;
  /** Reconnect backoff (ms) before single auto-retry on transient execd disconnect (default 750ms). */
  execdReconnectBackoffMs?: number;
  /** Protocol-safe mid-turn inbox injection mode (`'off'` | `'tool_result_note'`, default `'off'`). */
  midTurnInjectMode?: MidTurnInjectMode;
  /** Optional external AbortSignal (e.g. runner-daemon SIGTERM) and turn timeout override. */
  externalSignal?: AbortSignal;
  /** Optional recovery owner invoked when `releaseTurn` exhausts retries on a live socket. */
  onUnconfirmedTurnRelease?: (info: TurnReleaseObligation & {
    client: BoundaryClient;
    ownsClient: boolean;
  }) => Promise<void> | void;
  timeoutMs?: number;
  /** Optional explicit turn timeout policy (overrides env/default watchdog policy). */
  timeoutPolicy?: TurnTimeoutPolicy;
  /** Optional bounded RPC timeout (ms) for `turn.acquire` (defaults to `LEAF_ACQUIRE_TURN_TIMEOUT_MS` or `DEFAULT_ACQUIRE_TURN_RPC_TIMEOUT_MS`). */
  acquireTurnTimeoutMs?: number;
  /** Optional bounded non-429 retry configuration (default max 3 attempts, 5s/15s/45s backoff). */
  retryMaxAttempts?: number;
  retryBackoffMs?: readonly number[];
  retryMaxSameErrorAttempts?: number;
  /** Optional caller environment map (never leaks global process.env over HostTurnExecutor's env). */
  env?: NodeJS.ProcessEnv;
}

export interface TurnSummary {
  status: 'completed' | 'blocked' | 'busy' | 'idle' | 'interrupted' | 'failed';
  workspaceBudgetBlocked?: true;
  reason?: string;
  failureDetail?: string;
  retryAfterMs?: number;
  /** The Kernel already suspended this actor and posted the configuration alert. */
  apiConfigHeld?: true;
  /** CLI hold reason already committed with the released owner batch. */
  cliAuthHeld?: string;
  /** Billing/credit hold reason already committed with the released owner batch. */
  billingHeld?: string;
  quarantinedAtCommit?: boolean;
  quarantinedBackoffMs?: number;
  providerCircuitOpenAtCommit?: boolean;
  retryAttempt?: number;
  retryMaxAttempts?: number;
  retryExhausted?: boolean;
  retryCircuitBreakerTripped?: boolean;
  actorId: string;
  sessionId: string;
  turnId: string;
  stepsCompleted: number;
  drainedInboxSeqs: number[];
  readTraceBodies: Record<string, { text: string; expired: boolean }>;
  sealedCalls: number;
  finalReplyText?: string;
  externalSessionId?: string;
  usage?: DelegateUsage;
  frozenPrefixHash?: string;
  spilledTraceIds?: string[];
  compactHintsEmitted?: EmittableCompactHintLevel[];
  autoCompacted?: boolean;
  compactNoteId?: string;
  streamEventsCount?: number;
  storeStats: ReadOnlyStoreStats;
  ipcSent: Record<string, number>;
  committedSeq: number;
}

export function formatTurnFailureReason(
  error: unknown,
  phase: 'acquire' | 'provider' | 'commit' | 'turn' = 'turn',
): string {
  if (error instanceof ExecdDisconnectedError) return error.message;
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const msg = raw.trim() || 'unknown_error';
  if (phase === 'turn' && isExecdDisconnectError(error)) {
    return /^execd_disconnected\b/i.test(msg) ? msg : `execd_disconnected: ${msg}`;
  }
  if (phase === 'turn' && error && typeof error === 'object' && 'code' in error) {
    const code = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code.trim() : '';
    if (
      /^(?:WORKTREE_REJECTED|WRITE_SCOPE_VIOLATION|SANDBOX_ERROR|INVALID_PARAMS|INVALID_REQUEST|METHOD_NOT_FOUND|FRAME_TOO_LARGE|UNAUTHORIZED|CONNECTION_FAILED)$/.test(code) &&
      !msg.startsWith(code)
    ) {
      return `${code}: ${msg}`;
    }
  }
  if (phase === 'acquire') return msg.startsWith('acquire_failed') ? msg : `acquire_failed: ${msg}`;
  if (phase === 'provider') {
    const status = error && typeof error === 'object' && 'status' in error ? Number((error as { status?: unknown }).status) : undefined;
    if (status === 404 || (status === undefined && /^(?:404\b)|\b(?:http\s*404|status(?: code)?[:= ]+404|model_404|model_not_found)\b/i.test(msg))) {
      return msg.startsWith('model_404') ? msg : `model_404: ${msg}`;
    }
    const classified = classifyError(error);
    if (classified.kind === 'context_length') return msg.startsWith('context_length') ? msg : `context_length: ${msg}`;
    if (classified.kind === 'auth') {
      if (isModelPermissionError(classified, msg)) {
        return msg.startsWith('model_access_denied') ? msg : `model_access_denied: ${msg}`;
      }
      return msg.startsWith('auth_error') ? msg : `auth_error: ${msg}`;
    }
    const isIncompleteToolHistory =
      /incomplete tool history|tool_history_incomplete|tool_use.*without.*tool_result|tool_result.*without.*tool_use|unexpected `tool_use_id`/i.test(msg);
    if (classified.kind === 'request' || isIncompleteToolHistory) {
      const detail = isIncompleteToolHistory && !/incomplete_tool_history/i.test(msg) ? `incomplete_tool_history: ${msg}` : msg;
      return detail.startsWith('client_400_non_retryable') ? detail : `client_400_non_retryable: ${detail}`;
    }
    return msg.startsWith('provider_error') ? msg : `provider_error: ${msg}`;
  }
  return msg;
}

type RepairBatchResult =
  | { status: 'ok'; sealedCalls: number }
  | { status: 'conflict'; reason: string };

async function repairOpenBatchIfNeeded(
  store: ReadOnlyLocalStore,
  client: BoundaryClient,
  actorId: string,
  turnId: string,
  sessionId: string,
  leaseEpoch?: number,
): Promise<RepairBatchResult> {
  let lastConflictReason = 'repair_stale_conflict';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const repairPlan = store.withReadSnapshot(() => {
      const rawView = store.view.entries(actorId, true);
      if (rawView.length === 0) return null;
      const snap = store.readActorContextSnapshot(actorId);
      const sealEntries: SealViewEntry[] = rawView.map((ve) => {
        const msg = store.messages.get(ve.entryId);
        const meta = msg?.meta ?? {};
        let toolCalls = Array.isArray(meta.toolCalls) ? (meta.toolCalls as ToolCallSpec[]) : undefined;
        if ((!toolCalls || toolCalls.length === 0) && (ve.entryKind === 'assistant' || msg?.role === 'assistant')) {
          const parsedF3 = parseF3AssistantContent(meta.content ?? msg?.summary);
          if (parsedF3 && parsedF3.toolCalls.length > 0) toolCalls = parsedF3.toolCalls;
        }
        return {
          entryId: ve.entryId, entryKind: ve.entryKind, active: ve.active, toolCalls,
          failed: meta.failed === true,
          assistantId: typeof meta.assistantId === 'string' ? meta.assistantId : undefined,
          callId: typeof meta.callId === 'string' ? meta.callId : undefined,
        };
      });

      const pendingMessages: BoundaryMessageInput[] = [];
      const pendingViewEntries: BoundaryViewEntryInput[] = [];
      let nextPos = (rawView.at(-1)?.position ?? 0) + 1;

      const adapter: SealStoreAdapter = {
        getViewEntries: () => sealEntries,
        getCallStartEvents: (assistantId: string): SealCallStartEvent[] => {
          const started = store.messages.get(assistantId)?.meta?.startedCalls;
          return Array.isArray(started) ? (started as SealCallStartEvent[]) : [];
        },
        findBoundResult: (reservedName: string): ToolResultRecord | undefined => {
          const m = store.messages.get(reservedName);
          if (!m) return undefined;
          return {
            id: m.id, assistantId: String(m.meta.assistantId ?? ''), callId: String(m.meta.callId ?? ''),
            tool: String(m.meta.tool ?? ''), text: m.summary, isError: m.meta.isError === true,
            meta: m.meta as unknown as ToolResultRecord['meta'],
          };
        },
        writeToolResult: (record: ToolResultRecord) => {
          pendingMessages.push({
            id: record.id, role: 'tool', kind: 'tool', summary: record.text,
            tokenCount: Math.ceil(Buffer.byteLength(record.text, 'utf8') / 4),
            meta: { ...record.meta, isError: record.isError },
          });
        },
        appendToolViewEntry: (assistantId: string, callId: string, resultId: string) => {
          if (sealEntries.some((e) => e.entryKind === 'tool' && e.assistantId === assistantId && e.callId === callId)) return;
          pendingViewEntries.push({ entryId: resultId, entryKind: 'tool', position: nextPos++, active: true });
          sealEntries.push({ entryId: resultId, entryKind: 'tool', active: true, assistantId, callId });
        },
      };

      const sealed = sealOpenBatch(adapter);
      if (!sealed) return null;
      return { snap, sealed, pendingMessages, pendingViewEntries };
    });

    if (!repairPlan) return { status: 'ok', sealedCalls: 0 };

    try {
      await client.commitBoundary({
        actorId,
        turnId,
        ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
        idempotencyKey: `seal:${sessionId}:${repairPlan.sealed.assistantId}:g${repairPlan.snap.contextGeneration}:a${attempt}`,
        expectedSyncSeq: repairPlan.snap.actorVersion,
        expectedContextGeneration: repairPlan.snap.contextGeneration,
        expectedViewWatermark: repairPlan.snap.viewWatermarkPos,
        messages: repairPlan.pendingMessages,
        viewEntries: repairPlan.pendingViewEntries,
      });
      return {
        status: 'ok',
        sealedCalls:
          repairPlan.sealed.unknown.length + repairPlan.sealed.notRun.length + repairPlan.sealed.kept.length,
      };
    } catch (err) {
      if (err instanceof BoundaryStale) {
        if (err.conflictClass === 'actor_state_changed') {
          return { status: 'conflict', reason: 'actor_state_changed' };
        }
        lastConflictReason = `repair_stale_${err.conflictClass}`;
        // Concurrent compact or view advance invalidated proposed repair: discard and reconstruct from new active view.
        continue;
      }
      throw err;
    }
  }
  // Exhausted repair retries — NEVER return 0 and send an un-repaired tool batch to the model!
  return { status: 'conflict', reason: lastConflictReason };
}

function mapAcquireLockRejection(
  lock: Extract<AcquireTurnResult, { ok: false }>,
  actorId: string,
): { status: TurnSummary['status']; extra: Partial<TurnSummary> } {
  const lockReason = (lock as { reason?: string }).reason;
  if (lockReason === 'actor_not_found') return { status: 'failed', extra: { reason: `actor_not_found: ${actorId}` } };
  if (lockReason === 'engine_halted_fatal') {
    const halted = lock as { engine?: string; haltReason?: string };
    return { status: 'blocked', extra: { reason: `ENGINE_HALTED_FATAL:${halted.engine ?? 'unknown'}:${halted.haltReason ?? 'halted'}` } };
  }
  if (
    lockReason === 'actor_held' || lockReason === 'scheduler_draining' ||
    lockReason === 'actor_terminal' || lockReason === 'actor_quarantined' || lockReason === 'provider_circuit_open'
  ) {
    const retryAfterMs =
      'retryAfterMs' in lock && typeof lock.retryAfterMs === 'number' && Number.isFinite(lock.retryAfterMs) && lock.retryAfterMs > 0
        ? lock.retryAfterMs : undefined;
    return { status: 'idle', extra: { reason: lockReason, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) } };
  }
  if (lockReason === 'connection_closed') {
    return { status: 'interrupted', extra: { reason: 'connection_closed' } };
  }
  return { status: 'busy', extra: { reason: `actor_busy:${(lock as { activeTurnId?: string }).activeTurnId ?? 'unknown'}` } };
}

/**
 * Read-only runtime admission guard used before the Kernel turn claim.
 *
 * RuntimeRegistry.isSaturatedAtCapacity intentionally ignores zero-in-flight
 * cooldown/auth-quarantine snapshots so its polling hint does not hide an
 * actor from the normal settlement path. A runner turn has a stronger
 * requirement: when every enabled, non-fatal slot is unavailable and at least
 * one slot has a known recovery time, claiming a Kernel lease only to release
 * it creates a running/idle broadcast storm. Return a bounded retry hint while
 * preserving all-auth-required and all-halted-fatal settlement for cases that
 * have no temporary recovery timestamp.
 */
export async function classifyRuntimePreAcquireGate(
  registry: Pick<RuntimeRegistry, 'hasRuntimesFor' | 'getSnapshotsAsync'>,
  cli: string,
  modelFamily?: string,
  now: number = Date.now(),
  actorKind?: RuntimeSelectionContext['actorKind'],
): Promise<{ reason: 'all_cooldown' | 'runtime_at_capacity'; retryAfterMs?: number } | null> {
  if (!registry.hasRuntimesFor(cli)) return null;

  let snapshots: ReturnType<RuntimeRegistry['getSnapshots']>;
  try {
    // getSnapshotsAsync refreshes local and cross-process state before projecting
    // availability, including model-family cooldowns.
    snapshots = await registry.getSnapshotsAsync(cli, now, modelFamily);
  } catch {
    // Admission must remain fail-open here. The harness can report the storage
    // failure through its existing settlement path instead of inventing a hold.
    return null;
  }
  const roleSnapshots = actorKind === undefined
    ? snapshots
    : snapshots.map((snapshot) => projectSnapshotForActor(snapshot, { actorKind }));
  const eligible = roleSnapshots.filter(
    (snapshot) => snapshot.profile.enabled && snapshot.state !== 'halted_fatal',
  );
  if (eligible.length === 0 || eligible.some((snapshot) => snapshot.available > 0)) return null;

  const recoveryAt = eligible
    .flatMap((snapshot) => [snapshot.cooldownUntil, snapshot.authQuarantinedUntil ?? null])
    .filter((until): until is number => typeof until === 'number' && Number.isFinite(until) && until > now);

  // A cooldown or temporary auth quarantine mixed with full active slots is
  // still a temporary pool outage. Sleeping until the earliest recovery avoids
  // repeatedly taking and releasing a Kernel lease while peers are full.
  if (recoveryAt.length > 0) {
    const earliest = Math.min(...recoveryAt);
    return {
      reason: 'all_cooldown',
      retryAfterMs: Math.max(1, Math.ceil(earliest - now)),
    };
  }

  // `available === 0` with active snapshots can be caused by a full slot or a
  // stale cross-process capacity projection whose inFlight count is zero. Both
  // cases are safe to classify as transient capacity pressure. Leave pools made
  // solely of auth_required/halted_fatal snapshots to their existing settlement
  // path so they can emit the appropriate operator-facing guidance.
  if (eligible.some((snapshot) => snapshot.state === 'active')) {
    return { reason: 'runtime_at_capacity' };
  }
  return null;
}

export async function runTurnLoop(config: RunnerLoopConfig): Promise<TurnSummary> {
  const env = config.env ?? process.env;
  const isHandshake = config.actorId === RELEASE_CANARY_ACTOR_ID;
  const turnWallStartedAt = Date.now();
  const turnId = config.turnId?.trim() || `turn:${config.sessionId}:${Date.now()}`;
  const reserveCents = config.reserveCents ?? 25;

  const ownsStore = config.existingStore === undefined;
  const ownsClient = config.existingClient === undefined;
  const store = config.existingStore ?? new ReadOnlyLocalStore({ dbPath: config.dbPath, tracesDir: config.tracesDir });
  const client = config.existingClient ?? new BoundaryClient(config.socketPath, { env });

  const readTraceBodies: Record<string, { text: string; expired: boolean }> = {};
  const drainedInboxSeqs: number[] = [];

  let sealedCalls = 0;
  const progress: TurnProgress = {
    interrupted: false, stepsCompleted: 0, committedSeq: config.initialBatchSeq ?? 0,
    totalToolCallsCount: 0, apiStreamEventsCount: 0, failurePhase: 'turn',
  };
  let resolvedActorKind = 'worker';
  let lastFailureReason: string | undefined;
  let turnAcquired = false, liveTurnStarted = false;
  let stopHeartbeat: (() => void) | undefined;
  let activeLeaseEpoch: number | undefined;
  const failureSettlement: TurnFailureSettlementTracker = {
    unconfirmed: false,
    outcome: 'failed',
  };
  type ChatStop = { reason: string; seqs: number[]; issueId?: string | null };
  const pendingEpochInterrupts = new Map<number, { reason: string; mode?: string; stop?: ChatStop }>();
  let stopped: ChatStop | undefined;
  const getStoppedApiHistory = () => {
    if (stopped?.issueId === undefined) return;
    const history = progress.buildStopHistory?.(stopped.seqs);
    if (history?.messages.length) {
      return { expectedContextGeneration: history.expectedContextGeneration, messages: history.messages };
    }
  };
  let unsubscribeNotify: (() => void) | undefined;
  const live = new LiveEventPublisher(client, config.actorId, turnId);
  let lastStatus: TurnSummary['status'] = 'failed';
  let zeroCliTouchIdleExit = false;
  let enteredTurnExecution = false;

  const turnAbort = new AbortController();
  let discoveryTimer: NodeJS.Timeout | undefined;
  let stepBoundaryInterruptHandler: ((reason: string) => void) | null = null;
  let pendingStepBoundaryInterruptReason: string | null = null;
  const registerStepBoundaryInterrupt = (fn: (reason: string) => void) => {
    stepBoundaryInterruptHandler = fn;
    if (pendingStepBoundaryInterruptReason) {
      const r = pendingStepBoundaryInterruptReason;
      pendingStepBoundaryInterruptReason = null;
      fn(r);
    }
  };
  const onExternalAbort = () => {
    progress.interrupted = true;
    progress.interruptReason = typeof config.externalSignal?.reason === 'string' ? config.externalSignal.reason : 'turn_cancelled';
    if (!turnAbort.signal.aborted) turnAbort.abort(progress.interruptReason);
  };
  if (config.externalSignal?.aborted) onExternalAbort();
  else config.externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const emitApiReleaseTurnOutcome = async (
    outcomeClass: Parameters<typeof emitReleaseTurnOutcomeBestEffort>[1]['outcomeClass'],
    failureKind?: string | null,
    replyExcerpt?: string | null,
  ): Promise<void> => {
    await emitReleaseTurnOutcomeBestEffort(client, {
      turnId, actorId: config.actorId, actorKind: resolvedActorKind, isHandshake,
      stepsCompleted: progress.stepsCompleted, toolCallsCount: progress.totalToolCallsCount, streamEventsCount: progress.apiStreamEventsCount,
      startedAt: turnWallStartedAt, env,
      outcomeClass,
      failureKind: failureKind ?? null,
      replyExcerpt: replyExcerpt ?? null,
      settledAt: Date.now(),
    });
  };

  const makeSummary = (status: TurnSummary['status'], extra: Partial<TurnSummary> = {}): TurnSummary => {
    lastStatus = status;
    return {
      status, actorId: config.actorId, sessionId: config.sessionId, turnId, stepsCompleted: progress.stepsCompleted, drainedInboxSeqs,
      readTraceBodies, sealedCalls, storeStats: store.stats(), ipcSent: Object.fromEntries(client.sent), committedSeq: progress.committedSeq, ...extra,
    };
  };

  // Scoped stops are settled in the Kernel before notification. Report only
  // its exact selection, even if a late boundary was rejected as no longer owned.
  const withStop = (summary: TurnSummary): TurnSummary => {
    if (!stopped) return summary;
    lastStatus = 'interrupted';
    if (stopped.issueId !== undefined) {
      // Flush pending tokens under the original scope before tagging the terminal event.
      live.flush();
      live.setIssueId(stopped.issueId);
      if (stopped.issueId !== null) live.setMainInputSeq(undefined);
    }
    return { ...summary, status: 'interrupted', reason: stopped.reason, drainedInboxSeqs: stopped.seqs,
      retryAfterMs: undefined, retryAttempt: undefined };
  };
  try {
    if (turnAbort.signal.aborted) {
      return makeSummary('interrupted', { reason: progress.interruptReason ?? 'interrupted' });
    }
    if (ownsClient || !client.isConnected()) await client.connect();

    const applyInterrupt = (reason: string, mode?: string, stop?: ChatStop) => {
      if (stopped) return;
      stopped = stop;
      // A heartbeat on an already settled attempt would drop its lease before release.
      if (stop) stopHeartbeat?.();
      if (mode === 'step_boundary') {
        if (stepBoundaryInterruptHandler) stepBoundaryInterruptHandler(reason);
        else pendingStepBoundaryInterruptReason = reason;
        return;
      }
      progress.interrupted = true;
      progress.interruptReason = reason;
      if (!turnAbort.signal.aborted) turnAbort.abort(progress.interruptReason);
    };

    unsubscribeNotify = client.onNotify((notify) => {
      if (notify.event !== 'interrupt') return;
      const p = notify.payload as
        | { actorId?: string; turnId?: string; leaseEpoch?: number; reason?: string; mode?: string; cancelledInboxSeqs?: number[]; issueId?: string | null }
        | undefined;
      const notifyActorId = p?.actorId ?? (typeof notify.actorId === 'string' ? notify.actorId : undefined);
      if (notifyActorId && notifyActorId !== config.actorId) return;
      const notifyTurnId = p?.turnId ?? (typeof notify.turnId === 'string' ? notify.turnId : undefined);
      if (notifyTurnId && notifyTurnId !== turnId) return;
      const notifyLeaseEpoch =
        typeof p?.leaseEpoch === 'number' && Number.isFinite(p.leaseEpoch)
          ? p.leaseEpoch
          : typeof notify.leaseEpoch === 'number' && Number.isFinite(notify.leaseEpoch)
            ? notify.leaseEpoch
            : undefined;
      // Scoped stops carry the Kernel settlement reason at the top level.
      const reason = p?.cancelledInboxSeqs ? notify.reason ?? 'owner_stop' : p?.reason ?? notify.reason ?? 'interrupted';
      const mode = p?.mode ?? notify.mode;
      const stop = p?.cancelledInboxSeqs ? { reason, seqs: p.cancelledInboxSeqs, issueId: p.issueId } : undefined;
      if (notifyLeaseEpoch !== undefined) {
        if (activeLeaseEpoch === undefined) {
          const prev = pendingEpochInterrupts.get(notifyLeaseEpoch);
          // Immediate interrupts dominate step_boundary interrupts for the same leaseEpoch.
          if (!prev || (prev.mode === 'step_boundary' && mode !== 'step_boundary')) {
            pendingEpochInterrupts.set(notifyLeaseEpoch, { reason, mode, stop });
          }
          return;
        }
        if (notifyLeaseEpoch !== activeLeaseEpoch) return;
      }
      applyInterrupt(reason, mode, stop);
    });

    const rawExplicitInboxSeqs =
      config.inboxSeqs !== undefined
        ? config.inboxSeqs
        : config.resolveAcquireInboxSeqs?.(config.actorId, Date.now());
    const explicitAcquireInboxSeqs =
      rawExplicitInboxSeqs !== undefined
        ? [...new Set(rawExplicitInboxSeqs.filter((seq) => Number.isSafeInteger(seq) && seq > 0))].sort((a, b) => a - b)
        : undefined;
    if (explicitAcquireInboxSeqs !== undefined && explicitAcquireInboxSeqs.length === 0) {
      return makeSummary('idle', { reason: 'inbox_empty' });
    }

    // 0. Pre-acquire workspace budget gate: check locally via read-only SQLite BEFORE
    // acquiring the Kernel turn lock so an over-budget workspace never churns acquireTurn/releaseTurn,
    // turn_attempts, sync_actions, or Console running/idle status.
    const preActor = store.actors.get(config.actorId);
    if (preActor && preActor.status !== 'killed' && preActor.status !== 'closed') {
      const preSettings = readRuntimeSettings({
        settingsPath: config.settingsPath,
        dbPath: config.dbPath ?? store.dbPath,
        env,
      });
      const preLimits = budgetLimits(preSettings);
      const preInbox =
        explicitAcquireInboxSeqs !== undefined
          ? store.inbox.getBySeqs(config.actorId, explicitAcquireInboxSeqs.slice(0, 1))
          : store.inbox.peek(config.actorId, 1);
      if (preInbox.length > 0) {
        const policy = readRuntimePolicy(env, {
          dbPath: config.dbPath,
          policyFilePath: config.policyFilePath,
        });
        const override = config.model?.trim() || undefined;
        const actor = override ? { ...preActor, model: override } : preActor;
        const role = config.role ?? (policy?.roleModels && actor.kind === 'worker' && !actor.model?.trim()
          ? resolveDelegateExecutionOptions(
              actor,
              explicitAcquireInboxSeqs !== undefined
                ? store.inbox.getBySeqs(actor.id, explicitAcquireInboxSeqs.slice(0, 64))
                : store.inbox.peek(actor.id, 64),
              store,
            ).role
          : undefined);
        const resolvedModel = override ?? resolveActorModel(actor.model, env, {
          dbPath: config.dbPath, policyFilePath: config.policyFilePath, settingsPath: config.settingsPath,
          actor, role, policy,
        });
        const plan = resolveTurnExecutionPlan({
          actor, resolvedModel, explicitRuntimeMode: config.runtimeMode, settings: preSettings, env, policy, role,
        });
        let preBillingMode: ReturnType<typeof turnBillingMode>;
        if (plan.transport === 'native-cli' || plan.transport === 'delegate-cli') {
          // Bare models and the unset-model sentinel do not identify the CLI.
          // Match the harness's driver selection and child credential inheritance.
          const cli = plan.transport === 'delegate-cli' ? plan.rawCli : resolveNativeHarnessTarget({
            runtimeMode: plan.runtimeMode, harnessDriverId: config.harnessDriverId, harnessRegistry: config.harnessRegistry,
            resolvedModelRaw: resolvedModel, actorModel: actor.model, env,
          }).rawCli;
          // Avoid opening a kernel turn for a saturated CLI. The harness
          // reserves under the shared lock after resolving the final driver.
          const cap = cli && cliCapacity(preSettings, cli, actor.kind);
          if (cap) {
            const file = resolveSettingsFilePath({ settingsPath: config.settingsPath, dbPath: config.dbPath ?? store.dbPath, env });
            if (file && await RuntimeCapacity.forCli(file).cliFullAsync(cap.id, cap.limit, actor.kind)) {
              return makeSummary('busy', { reason: 'runtime_at_capacity' });
            }
          }
          if (cli && config.runtimeRegistry) {
            const runtimeGate = await classifyRuntimePreAcquireGate(
              config.runtimeRegistry,
              cli,
              resolveRuntimeModelFamily({ rawCli: cli, effectiveModel: resolvedModel, hasEffectiveModel: true }),
              config.runtimeRegistry.nowMs(),
              actor.kind,
            );
            if (runtimeGate) {
              return makeSummary('busy', {
                reason: runtimeGate.reason,
                ...(runtimeGate.retryAfterMs !== undefined ? { retryAfterMs: runtimeGate.retryAfterMs } : {}),
              });
            }
          }
          const cliBillingEnv = resolveCliBillingEnv(env, {
            cli,
            sandboxed:
              plan.transport === 'delegate-cli' &&
              Boolean(config.delegateExecutor || config.requireSandboxedDelegate),
            isolated: Boolean(cli && config.runtimeRegistry?.hasRuntimesFor(cli)),
          });
          preBillingMode = turnBillingMode(cli ?? plan.modelRaw, cliBillingEnv);
        } else {
          const local = config.provider?.localFree || isLoopbackBaseUrl(preSettings.providerBaseUrl) ||
            turnBillingMode(resolvedModel, env) === 'local_free';
          preBillingMode = local ? 'local_free' : 'billed';
        }
        if (preLimits.dailyBudgetCents || preLimits.monthlyBudgetCents || preSettings.cliMaxConcurrent) {
          const block = workspaceBudgetBlockDetail(
            store.db, preSettings, preBillingMode, Date.now(), workspaceTurnReservationId(actor.id, turnId),
          );
          if (block) {
            return makeSummary('blocked', { reason: block.reason, workspaceBudgetBlocked: true });
          }
        }
      }
    }

    // 1. Single-actor single-active-turn mutex with monotonic leaseEpoch & durable TurnAttempt claim
    if (turnAbort.signal.aborted) {
      return makeSummary('interrupted', { reason: progress.interruptReason ?? 'interrupted' });
    }
    const envAcquireTimeoutRaw = env.LEAF_ACQUIRE_TURN_TIMEOUT_MS?.trim();
    const envAcquireTimeoutMs =
      envAcquireTimeoutRaw && Number.isFinite(Number(envAcquireTimeoutRaw)) && Number(envAcquireTimeoutRaw) > 0
        ? Math.max(1, Math.floor(Number(envAcquireTimeoutRaw)))
        : undefined;
    const acquireTurnTimeoutMs =
      config.acquireTurnTimeoutMs !== undefined &&
      Number.isFinite(config.acquireTurnTimeoutMs) &&
      config.acquireTurnTimeoutMs > 0
        ? Math.max(1, Math.floor(config.acquireTurnTimeoutMs))
        : envAcquireTimeoutMs;
    const acquireOpts = {
      ...(explicitAcquireInboxSeqs !== undefined ? { inboxSeqs: explicitAcquireInboxSeqs } : {}),
      ...(config.retryMaxAttempts !== undefined ? { maxAttempts: config.retryMaxAttempts } : {}),
      ...(acquireTurnTimeoutMs !== undefined ? { timeoutMs: acquireTurnTimeoutMs } : {}),
    };
    progress.failurePhase = 'acquire';
    const lock = await client.acquireTurn(
      config.actorId,
      turnId,
      Object.keys(acquireOpts).length > 0 ? acquireOpts : undefined,
    );
    progress.failurePhase = 'turn';
    if (!lock.ok) {
      const rej = mapAcquireLockRejection(lock, config.actorId);
      return makeSummary(rej.status, rej.extra);
    }
    turnAcquired = true;
    activeLeaseEpoch = typeof lock.leaseEpoch === 'number' ? lock.leaseEpoch : undefined;
    if (activeLeaseEpoch !== undefined) {
      stopHeartbeat = startTurnHeartbeat(client, lock, applyInterrupt);
    }
    if (pendingEpochInterrupts.size > 0) {
      const matched =
        activeLeaseEpoch !== undefined
          ? pendingEpochInterrupts.get(activeLeaseEpoch)
          : pendingEpochInterrupts.values().next().value;
      pendingEpochInterrupts.clear();
      if (matched) {
        applyInterrupt(matched.reason, matched.mode, matched.stop);
      }
    }

    // 2. Local read-only bootstrap: actor + inbox + view (0 cross-process read IPC)
    const actor = store.actors.get(config.actorId);
    if (!actor) return makeSummary('failed', { reason: `actor_not_found: ${config.actorId}` });
    resolvedActorKind = actor.kind;
    if (actor.status === 'killed' || actor.status === 'closed') {
      if (config.workerLifecycle?.get(config.actorId) &&
          !(actor.status === 'closed' && store.actors.isIdleArchive(actor.id))) {
        await config.workerLifecycle
          .closeWorker(config.actorId, { reason: actor.status === 'killed' ? 'actor_cancelled' : 'actor_closed' })
          .catch(() => {});
      }
      return makeSummary('interrupted', { reason: `actor_${actor.status}` });
    }

    config.workerLifecycle?.reconcileAcquiredWorker(config.actorId, actor.status);

    if (actor.detachedWorkspaceJson && lock.claimedInboxSeqs?.length !== 0) {
      if (activeLeaseEpoch === undefined) return makeSummary('interrupted', { reason: 'missing_lease_epoch' });
      // A process with the old cwd cannot be reused even at the same pathname.
      await config.workerLifecycle?.evictSession(actor.id, { preserveSessionId: true });
      const { restoreWorkerWorktree } = await import('./resumable-worktree.ts');
      const reason = await restoreWorkerWorktree({
        db: store.db, client, actorId: actor.id, turnId, leaseEpoch: activeLeaseEpoch,
        workspaceJson: actor.detachedWorkspaceJson, override: config.worktreePath, env,
      });
      if (reason) return makeSummary('interrupted', { reason });
    }

    // 3. Reentrant idempotent repair of any half-written tool batch from a prior crashed turn
    const repairResult = await repairOpenBatchIfNeeded(
      store,
      client,
      config.actorId,
      turnId,
      config.sessionId,
      activeLeaseEpoch,
    );
    if (repairResult.status === 'conflict') {
      return makeSummary('interrupted', { reason: repairResult.reason });
    }
    sealedCalls = repairResult.sealedCalls;

    // 4. Read exact Kernel-claimed inbox batch locally (zero IPC, nothing drained until atomic commit!)
    let peekedInbox: InboxRecord[];
    if (Array.isArray(lock.claimedInboxSeqs)) {
      if (lock.claimedInboxSeqs.length === 0) {
        zeroCliTouchIdleExit = true;
        return makeSummary('idle', { reason: 'inbox_empty' });
      }
      peekedInbox = store.inbox.getBySeqs(config.actorId, lock.claimedInboxSeqs);
    } else if (explicitAcquireInboxSeqs !== undefined) {
      peekedInbox = store.inbox.getBySeqs(config.actorId, explicitAcquireInboxSeqs);
    } else {
      peekedInbox = store.inbox.peek(config.actorId, 64);
    }
    if (peekedInbox.length === 0) {
      zeroCliTouchIdleExit = true;
      return makeSummary('idle', { reason: 'inbox_empty' });
    }
    if (peekedInbox.every((m) => m.readUrgency === 'next')) {
      if (explicitAcquireInboxSeqs !== undefined) {
        zeroCliTouchIdleExit = true;
        return makeSummary('idle', { reason: 'inbox_empty' });
      }
      // Unbounded check past any >=64 readUrgency='next' prefix so a trailing waking row
      // can never be starved into an infinite dispatch -> idle livelock.
      const wakingTail = store.inbox.peekWaking(config.actorId, 64);
      if (wakingTail.length === 0) {
        zeroCliTouchIdleExit = true;
        return makeSummary('idle', { reason: 'inbox_empty' });
      }
      const seenSeqs = new Set(peekedInbox.map((m) => m.seq));
      for (const item of wakingTail) {
        if (!seenSeqs.has(item.seq)) {
          seenSeqs.add(item.seq);
          peekedInbox.push(item);
        }
      }
      peekedInbox.sort((a, b) => a.seq - b.seq);
    }
    // A new constrained row can arrive between polling and the Kernel claim.
    for (const item of peekedInbox) {
      const required = inboxRequiredCapabilities(item.payload);
      if (required.some((cap) => !config.assignedCapabilities?.includes(cap)) &&
          isTrustedRoutingInboxRow(item.senderId, item.kind, store.actors.get(item.senderId)?.kind)) {
        zeroCliTouchIdleExit = true;
        return makeSummary('idle', { reason: 'node_capabilities_required' });
      }
    }
    const deadline = discoveryDeadline(peekedInbox);
    if (deadline !== null && deadline > Date.now()) {
      discoveryTimer = setTimeout(() => applyInterrupt('discovery_deadline'), deadline - Date.now());
    }
    const kernelPriorRetry =
      lock.priorRetry !== undefined ? priorRetryFromKernelAcquire(lock.priorRetry) : undefined;
    const kernelAttemptNum =
      typeof lock.attemptNum === 'number' && Number.isFinite(lock.attemptNum) && lock.attemptNum >= 1
        ? Math.floor(lock.attemptNum)
        : undefined;
    // Kernel-frozen `lock.maxAttempts` is the SINGLE authority after acquire across
    // API Runner, Harness Runner, and crash recovery.
    const kernelMaxAttempts =
      typeof lock.maxAttempts === 'number' && Number.isFinite(lock.maxAttempts) && lock.maxAttempts >= 1
        ? Math.floor(lock.maxAttempts)
        : config.retryMaxAttempts;
    const kernelSeqPriorAttempts =
      lock.seqPriorAttempts && typeof lock.seqPriorAttempts === 'object'
        ? lock.seqPriorAttempts
        : undefined;
    const turnIssueId = resolveEffectiveTurnIssueId({ actor, peekedInbox });
    live.setIssueId(resolveLiveTurnIssueId({ actor, peekedInbox }));
    liveTurnStarted = true;

    // Bind all harnesses to the same claimed batch, lease and retry policy.
    const runtimePolicy = readRuntimePolicy(env, {
      dbPath: config.dbPath,
      policyFilePath: config.policyFilePath,
    });
    const delegateExecOpts = actor.kind === 'worker'
      ? resolveDelegateExecutionOptions(actor, peekedInbox, store)
      : {};
    const effectiveRole = config.role ?? delegateExecOpts.role;
    const rolePolicy = runtimePolicy
      ? resolveActorRoleModelPolicy(runtimePolicy, actor, effectiveRole)
      : undefined;
    const effectiveSandboxMode = clampSandboxModeWithRolePolicy(
      clampSandboxModeWithRolePolicy(config.sandboxMode, delegateExecOpts.sandboxMode),
      rolePolicy?.sandboxMode,
    );
    const modelOverride = config.model?.trim() || undefined;
    const requestedWorktreeRaw = config.worktreePath?.trim() || undefined;
    // Only the local Owner issue delivery carries an execution directory. Never
    // infer it from mutable issue metadata, text, CCs or other actors' payloads.
    let task = peekedInbox.find(m => m.senderId === 'user' && m.kind === 'issue_say' &&
      m.payload.cc !== true && m.payload.taskCwd !== undefined);
    const hint = peekedInbox.find(m => m.senderId === 'system' && m.kind === 'delivery_hint' &&
      m.payload.taskInputSeq !== undefined);
    if (hint) {
      const seq = hint.payload.taskInputSeq;
      const original = typeof seq === 'number' && Number.isSafeInteger(seq)
        ? store.inbox.getBySeqs(actor.id, [seq], { includeDrained: true })[0] : undefined;
      if (!original || original.senderId !== 'user' || original.kind !== 'issue_say' ||
          original.refId !== hint.refId || original.payload.cc === true || original.seq >= hint.seq) {
        throw new Error('Cannot verify the original task directory for a delivery hint');
      }
      task = original;
    }
    let taskCwd: string | undefined;
    if (task) {
      const checked = validateTaskCwd(task.payload.taskCwd, env);
      if (!checked.ok) throw new Error(checked.reason);
      if (actor.kind !== 'root' || peekedInbox.length !== 1 || requestedWorktreeRaw ||
          actor.workspace?.kind === 'worktree' || (actor.workspace?.kind === 'dir' && actor.workspace.writeScope !== undefined) ||
          isReadOnlyReleasePath(checked.resolved, env)) {
        throw new Error('Cannot apply task directory to a mixed batch, restricted workspace or read-only release');
      }
      taskCwd = checked.resolved;
    }
    const candidate = requestedWorktreeRaw ?? taskCwd ?? selectedDiscoveryProject({ actor, peekedInbox, store, env });
    const worktreeOverride = candidate && !isReadOnlyReleasePath(candidate, env) ? path.resolve(candidate) : undefined;
    const effectiveActorBase =
      modelOverride !== undefined || worktreeOverride !== undefined
        ? {
            ...actor,
            ...(modelOverride !== undefined ? { model: modelOverride } : {}),
            ...(worktreeOverride !== undefined
              ? {
                  workDir: worktreeOverride,
                  ...(taskCwd
                    ? { workspace: { kind: 'dir' as const, root: taskCwd } }
                    : actor.workspace && (actor.workspace.kind === 'worktree' || actor.workspace.kind === 'dir')
                    ? { workspace: { ...actor.workspace, root: worktreeOverride } }
                    : {}),
                }
              : {}),
          }
        : actor;
    const resolvedModelRaw =
      modelOverride ??
      resolveActorModel(effectiveActorBase.model, env, {
        dbPath: config.dbPath,
        policyFilePath: config.policyFilePath,
        settingsPath: config.settingsPath,
        actor: effectiveActorBase,
        role: effectiveRole,
        policy: runtimePolicy,
      });
    const apiFromDelegate = extractApiModelFromDelegatePrefix(resolvedModelRaw);
    const effectiveResolvedModelRaw = apiFromDelegate ?? resolvedModelRaw;
    const isDelegateModel = !apiFromDelegate && effectiveResolvedModelRaw.startsWith('delegate:');
    const effectiveRuntimeMode = isDelegateModel
      ? undefined
      : resolveActorRuntimeMode(effectiveActorBase, {
          explicit: config.runtimeMode, resolvedModel: effectiveResolvedModelRaw,
          settingsPath: config.settingsPath, dbPath: config.dbPath, env,
          policy: runtimePolicy, role: effectiveRole,
        });
    const commonHarness = {
      actor:
        isDelegateModel && !effectiveActorBase.model?.startsWith('delegate:')
          ? { ...effectiveActorBase, model: effectiveResolvedModelRaw }
          : effectiveActorBase,
      peekedInbox, store, client, turnId, reserveCents, committedSeq: progress.committedSeq, sealedCalls, readTraceBodies,
      leaseEpoch: activeLeaseEpoch, kernelAttemptNum, kernelSeqPriorAttempts, kernelPriorRetry, failureSettlement,
      turnAbort, getInterrupted: () => ({ interrupted: progress.interrupted, reason: progress.interruptReason }),
      live, registerStepBoundaryInterrupt, tracesDir: config.tracesDir, sessionId: config.sessionId, env,
      onEngineHaltAlert: config.onEngineHaltAlert, timeoutMs: config.timeoutMs, timeoutPolicy: config.timeoutPolicy,
      harnessRegistry: config.harnessRegistry, harnessDriverId: config.harnessDriverId, runtimeRegistry: config.runtimeRegistry,
      workerLifecycle: config.workerLifecycle, settingsPath: config.settingsPath, policyFilePath: config.policyFilePath,
      dbPath: config.dbPath, compactAtTokens: config.compactAtTokens, sandboxMode: effectiveSandboxMode,
      ...(effectiveRole ? { role: effectiveRole } : {}),
      ...(config.execdClient ? { execdClient: config.execdClient } : {}),
      retryMaxAttempts: kernelMaxAttempts, retryBackoffMs: config.retryBackoffMs,
      retryMaxSameErrorAttempts: config.retryMaxSameErrorAttempts,
    };
    enteredTurnExecution = true;
    if (!isDelegateModel && effectiveRuntimeMode === 'api') {
      live.publishRunning(peekedInbox);
      const apiTurnConfig = {
        ...config,
        ...(config.createToolExecutor ? { toolExecutor: config.createToolExecutor(taskCwd) } : {}),
        ...(explicitAcquireInboxSeqs !== undefined || taskCwd ? { midTurnInjectMode: 'off' as const } : {}),
      };
      const apiSummary = await runApiHarnessTurn({
        selectedProject: requestedWorktreeRaw || (taskCwd && config.createToolExecutor) ? undefined : worktreeOverride,
        ...commonHarness, progress, config: apiTurnConfig, turnIssueId, turnWallStartedAt, drainedInboxSeqs,
        resolvedModelRaw: effectiveResolvedModelRaw, isHandshake, makeSummary, emitApiReleaseTurnOutcome,
        ...(rolePolicy?.effort ? { roleEffort: rolePolicy.effort } : {}),
      });
      lastStatus = apiSummary.status;
      if (apiSummary.status === 'failed' && apiSummary.reason) {
        lastFailureReason = apiSummary.reason;
      }
      return withStop(apiSummary);
    }
    const explicitHarnessEffort = normalizeAgyEffort(config.reasoningEffort);
    const harnessSummary = isDelegateModel
      ? await runDelegateTurn({ ...commonHarness, skillsDirs: config.skillsDirs, onEvent: config.onEvent, delegateExecutor: config.delegateExecutor, requireSandboxedDelegate: config.requireSandboxedDelegate })
      : await runAgyCliTurn({
          ...commonHarness, runtimeMode: effectiveRuntimeMode, skillsDirs: config.skillsDirs, coreConfigPath: config.coreConfigPath,
          onEvent: config.onEvent, executor: config.agyCliExecutor,
          delegateExecutor: config.delegateExecutor,
          ...(explicitHarnessEffort ? { effort: explicitHarnessEffort } : {}),
        });
    lastStatus = harnessSummary.status;
    if (harnessSummary.status === 'failed' && harnessSummary.reason) {
      lastFailureReason = harnessSummary.reason;
    }
    return withStop(harnessSummary);
  } catch (error) {
    lastStatus = 'failed';
    const checkpointFailed = isSpendCheckpointFailure(error);
    if (checkpointFailed) progress.failurePhase = 'commit';
    const boundaryIntReason = getBoundaryCommitInterruptedReason(error);
    const isAbort =
      boundaryIntReason !== null ||
      (!(error instanceof ExecdDisconnectedError) &&
        !(error instanceof ProviderHttpError) &&
        (progress.interrupted || turnAbort.signal.aborted || (!checkpointFailed && error instanceof Error && error.message.includes('aborted'))));
    lastStatus = isAbort ? 'interrupted' : 'failed';
    const abortReason = typeof turnAbort.signal.reason === 'string' ? turnAbort.signal.reason : undefined;
    const reason = isAbort && !checkpointFailed
      ? (boundaryIntReason ?? progress.interruptReason ?? abortReason ?? (error instanceof Error ? error.message : 'interrupted'))
      : formatTurnFailureReason(error, progress.failurePhase);
    if (!isAbort) lastFailureReason = reason;
    const classified = isAbort ? null : classifyError(error);
    const isQuotaOrRateLimit =
      !checkpointFailed && !isAbort &&
      (classified?.kind === 'throttle' || classified?.status === 429 ||
        isQuotaOrRateLimitFailure(reason, error instanceof Error ? error.message : ''));
    const isNonTransientApiError = checkpointFailed ||
      !isAbort &&
      (classified?.status === 404 || classified?.kind === 'auth' || classified?.kind === 'request' ||
        isFatalActorRequestError(error) || /^(?:model_404|model_access_denied|auth_error|client_400_non_retryable):/i.test(reason));
    const isRejectedUpstream401 =
      !isAbort && classified?.kind === 'auth' && classified?.status === 401 &&
      !/\bno\s+api\s+key\b|\bmissing\s+(?:api[_ ]?key|credentials?)\b/i.test(reason);

    const catchOutcome = checkpointFailed
      ? { outcomeClass: 'local_fault' as const, failureKind: 'spend_checkpoint_failed' }
      : classifyReleaseTurnOutcome({
        status: isAbort ? 'interrupted' : 'failed', failed: !isAbort, aborted: isAbort,
        isNonTransientApiError: isNonTransientApiError && !isRejectedUpstream401, isQuotaOrRateLimit,
        httpStatus: classified?.status, credential: isRejectedUpstream401 ? 'rejected' : undefined,
        reason, error, stepsCompleted: progress.stepsCompleted, streamEventsCount: progress.apiStreamEventsCount,
      });
    if (turnAcquired) {
      await emitApiReleaseTurnOutcome(catchOutcome.outcomeClass, catchOutcome.failureKind, progress.finalReplyText ?? reason);
    }
    const effectiveFailureReason =
      failureSettlement.unconfirmed &&
      typeof failureSettlement.reason === 'string' &&
      failureSettlement.reason.startsWith('spend_accounting_ledger_write_failed:')
        ? failureSettlement.reason
        : reason;
    let retryExtra: Partial<TurnSummary> = {};
    // Only the outer provider failure reaches here, after any credential failover.
    const configFailure = classified?.kind === 'throttle' ? undefined
      : classified?.status === 404 ? 'model_404'
      : classified?.kind === 'auth' ? (isModelPermissionError(classified, reason) ? 'model_access_denied' : 'auth_error')
      : classified?.status === undefined && reason.startsWith('model_404:') ? 'model_404'
      : classified?.status === undefined && reason.startsWith('model_access_denied:') ? 'model_access_denied'
      : undefined;
    if (checkpointFailed && progress.settleApiTerminalFailure && turnAcquired) {
      retryExtra = await progress.settleApiTerminalFailure('spend_checkpoint_failed', effectiveFailureReason);
    } else if (configFailure && progress.settleApiTerminalFailure && turnAcquired && !isHandshake &&
        !isAbort && !progress.interrupted && !failureSettlement.unconfirmed && progress.failurePhase === 'provider') {
      retryExtra = await progress.settleApiTerminalFailure(configFailure);
    } else if (isQuotaOrRateLimit && classified?.retryAfterMs !== undefined) {
      retryExtra = { retryAfterMs: classified.retryAfterMs };
    } else if (!stopped && progress.settleApiRetry && turnAcquired && !isNonTransientApiError) {
      retryExtra = await progress.settleApiRetry(isAbort, effectiveFailureReason, isQuotaOrRateLimit, classified?.status);
    } else if (!stopped && turnAcquired && !failureSettlement.unconfirmed) {
      // Ensure any unhandled failure (including Harness exceptions or non-transient API
      // failures before settlement) carries explicit failed/interrupted settlement into finally releaseTurn.
      failureSettlement.unconfirmed = true;
      failureSettlement.outcome = isAbort ? 'interrupted' : 'failed';
      failureSettlement.reason = effectiveFailureReason.slice(0, 240);
    }
    if (!isAbort) lastFailureReason = retryExtra.reason ?? effectiveFailureReason;
    const catchUsage = progress.getRecordedTurnUsage?.();
    return withStop(makeSummary(isAbort ? 'interrupted' : 'failed', {
      reason: effectiveFailureReason,
      finalReplyText: progress.finalReplyText,
      ...(catchUsage ? { usage: catchUsage } : {}),
      ...retryExtra,
    }));
  } finally {
    clearTimeout(discoveryTimer);
    stopHeartbeat?.();
    progress.apiStepInterrupt?.dispose();
    if (unsubscribeNotify) unsubscribeNotify();
    if (liveTurnStarted) {
      live.emit({ kind: 'status', text: lastStatus, ...(lastFailureReason ? { meta: { reason: lastFailureReason } } : {}) });
    }
    config.externalSignal?.removeEventListener('abort', onExternalAbort);
    live.close();
    if (turnAcquired) {
      // Never downgrade an unconfirmed failure settlement to plain 'released'
      // (which would bypass retry budgets), retry transient release errors with bounded backoff,
      // and NEVER call client.close() on a shared (!ownsClient) transport (which would kill unrelated
      // concurrent actors and permanently wedge ensureConnected() via explicitlyClosed = true).
      const releaseOpts = failureSettlement.unconfirmed
        ? {
            outcome: failureSettlement.outcome,
            ...(failureSettlement.reason ? { failureReason: failureSettlement.reason } : {}),
          }
        : undefined;
      // Scoped stops are already terminal. A normal boundary cannot write their history.
      const stoppedApiHistory = getStoppedApiHistory();
      const releaseRequest = stoppedApiHistory ? { ...releaseOpts, stoppedApiHistory } : releaseOpts;
      let releaseConfirmed = false;
      let releasedByThisAttempt = false;
      for (let relAttempt = 0; relAttempt < 3; relAttempt += 1) {
        try {
          const relRes = await client.releaseTurn(config.actorId, turnId, activeLeaseEpoch, releaseRequest);
          if (isTurnReleaseConfirmed(relRes, turnId, activeLeaseEpoch)) {
            releaseConfirmed = true;
            // Distinguish `confirmed_terminal` (e.g. released:false + reason:'not_owned'/'not_active')
            // from `released_by_this_attempt` (released:true) — only the latter may advance idle CAS watermark.
            if (relRes && typeof relRes === 'object' && relRes.released === true) {
              releasedByThisAttempt = true;
            }
            break;
          }
          if (relAttempt < 2 && client.isConnected()) {
            await new Promise((r) => setTimeout(r, 25 * (relAttempt + 1)));
          }
        } catch (relErr) {
          if (
            relErr instanceof ProtocolError &&
            (relErr.code === 'TURN_NOT_OWNED' ||
              relErr.code === 'ATTEMPT_ALREADY_SETTLED' ||
              relErr.code === 'NOT_FOUND')
          ) {
            releaseConfirmed = true;
            break;
          }
          if (relAttempt < 2 && client.isConnected()) {
            await new Promise((r) => setTimeout(r, 25 * (relAttempt + 1)));
          }
        }
      }
      if (
        releasedByThisAttempt &&
        zeroCliTouchIdleExit &&
        !enteredTurnExecution &&
        sealedCalls === 0 &&
        !failureSettlement.unconfirmed &&
        activeLeaseEpoch !== undefined
      ) {
        const advance = resolveSafeEmptyReleaseWatermarkAdvance(store, config.actorId, turnId, activeLeaseEpoch);
        if (advance) {
          config.workerLifecycle?.advanceIdleEmptyReleaseWatermark(config.actorId, advance);
          const normExec = normalizeExecutor(config.delegateExecutor);
          if (normExec && typeof normExec.commitDelegateSessionWatermark === 'function') {
            await normExec
              .commitDelegateSessionWatermark({
                actorId: config.actorId,
                expectedPreviousWatermark: advance.expectedPreviousWatermark,
                watermark: advance.nextWatermark,
              })
              .catch(() => {});
          }
        }
      }
      if (!releaseConfirmed) {
        // Treat both synchronous throws and async rejections from
        // `onUnconfirmedTurnRelease` as an unresolved handoff and fall back to local
        // ownership recovery (isolated close or shared-client TurnReleaseReconciler).
        let handedOffToHost = false;
        if (config.onUnconfirmedTurnRelease) {
          try {
            await config.onUnconfirmedTurnRelease({
              actorId: config.actorId,
              turnId,
              leaseEpoch: activeLeaseEpoch,
              client,
              ownsClient,
              ...(releaseOpts ? { outcome: releaseOpts.outcome, failureReason: releaseOpts.failureReason } : {}),
            });
            handedOffToHost = true;
          } catch (handoffErr) {
            const msg = handoffErr instanceof Error ? handoffErr.message : String(handoffErr);
            process.stderr.write(
              `[runner.turn-release] onUnconfirmedTurnRelease handoff failed for ${config.actorId}/${turnId}: ${msg}; falling back to local release recovery\n`,
            );
          }
        }
        if (!handedOffToHost) {
          if (ownsClient) {
            // Safe to close ONLY an isolated per-turn client so Kernel's disconnect recovery reclaims the lease.
            await client.close().catch(() => {});
          } else {
            // Shared transport without an explicit host callback (or after handoff failure):
            // schedule non-destructive background retries without ever closing the shared client.
            scheduleSharedClientTurnReleaseRetry({
              client,
              actorId: config.actorId,
              turnId,
              leaseEpoch: activeLeaseEpoch,
              releaseOpts,
            });
          }
        }
      }
    }
    if (ownsClient) await client.close();
    if (ownsStore) store.close();
  }
}

const sharedClientReleaseRetryQueues = new WeakMap<
  BoundaryClient,
  { reconciler: TurnReleaseReconciler; unsubscribeDisconnect: () => void }
>();

export function getSharedClientPendingReleaseCount(client: BoundaryClient): number {
  return sharedClientReleaseRetryQueues.get(client)?.reconciler.size ?? 0;
}

export function scheduleSharedClientTurnReleaseRetry(input: {
  client: BoundaryClient;
  actorId: string;
  turnId: string;
  leaseEpoch: number | undefined;
  releaseOpts: TurnReleaseOptions | undefined;
  backoffMs?: readonly number[];
  reconcileIntervalMs?: number;
  maxConcurrency?: number;
}): void {
  const { client, actorId, turnId, leaseEpoch, releaseOpts } = input;
  if (!client.isConnected()) return;
  let queue = sharedClientReleaseRetryQueues.get(client);
  if (!queue) {
    let entryRef: { reconciler: TurnReleaseReconciler; unsubscribeDisconnect: () => void } | null = null;
    const cleanupQueue = () => {
      const current = sharedClientReleaseRetryQueues.get(client);
      if (!current || (entryRef && current !== entryRef)) return;
      sharedClientReleaseRetryQueues.delete(client);
      current.unsubscribeDisconnect();
    };
    const reconciler = new TurnReleaseReconciler({
      client,
      backoffMs: input.backoffMs ?? DEFAULT_RELEASE_RETRY_BACKOFF_MS,
      reconcileIntervalMs: input.reconcileIntervalMs ?? DEFAULT_RELEASE_RECONCILE_INTERVAL_MS,
      maxConcurrency: input.maxConcurrency ?? DEFAULT_MAX_CONCURRENT_TURN_RELEASES,
      onDrained: cleanupQueue,
    });
    const unsubscribeDisconnect = client.onDisconnect(() => {
      reconciler.clear();
      cleanupQueue();
    });
    entryRef = { reconciler, unsubscribeDisconnect };
    queue = entryRef;
    sharedClientReleaseRetryQueues.set(client, queue);
  }
  // NEVER evict or abandon unresolved owned leases due to queue capacity;
  // TurnReleaseReconciler bounds concurrent RPCs on one shared `.unref()` timer instead.
  queue.reconciler.enqueue({
    actorId,
    turnId,
    ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
    ...(releaseOpts ? { outcome: releaseOpts.outcome, ...(releaseOpts.failureReason ? { failureReason: releaseOpts.failureReason } : {}) } : {}),
  });
}

async function runStandalonePoolLoop<TSummary extends { status: string; committedSeq: number }>(opts: {
  dbPath: string;
  tracesDir: string;
  socketPath: string;
  actorId: string;
  sessionId: string;
  poolMaxTurns: number;
  poolIdleExitMs: number;
  initialBatchSeq: number;
  runTurn: (turnOpts: {
    sessionId: string;
    initialBatchSeq: number;
    existingStore: ReadOnlyLocalStore;
    existingClient: BoundaryClient;
  }) => Promise<TSummary>;
}): Promise<void> {
  const sharedStore = new ReadOnlyLocalStore({ dbPath: opts.dbPath, tracesDir: opts.tracesDir });
  const sharedClient = new BoundaryClient(opts.socketPath);
  await sharedClient.connect();
  try {
    let turnsRun = 0;
    let idleSince = 0;
    let idleSleepMs = 8;
    let seq = opts.initialBatchSeq;
    while (turnsRun < opts.poolMaxTurns) {
      if (!sharedStore.inbox.hasWaking(opts.actorId)) {
        if (idleSince === 0) idleSince = Date.now();
        if (Date.now() - idleSince >= opts.poolIdleExitMs) break;
        await new Promise((r) => setTimeout(r, idleSleepMs));
        idleSleepMs = Math.min(250, idleSleepMs * 2);
        continue;
      }
      const summary = await opts.runTurn({
        sessionId: `${opts.sessionId}:t${turnsRun + 1}`,
        initialBatchSeq: seq,
        existingStore: sharedStore,
        existingClient: sharedClient,
      });
      if (summary.status === 'idle' || summary.status === 'busy') {
        if (idleSince === 0) idleSince = Date.now();
        if (Date.now() - idleSince >= opts.poolIdleExitMs) break;
        await new Promise((r) => setTimeout(r, idleSleepMs));
        idleSleepMs = Math.min(250, idleSleepMs * 2);
        continue;
      }
      idleSince = 0;
      idleSleepMs = 8;
      seq = summary.committedSeq;
      turnsRun += 1;
      process.stdout.write(`${JSON.stringify(summary)}\n`);
    }
  } finally {
    await sharedClient.close();
    sharedStore.close();
  }
}

async function runStandaloneRunnerCli(): Promise<never> {
  const {
    LEAF_STATE_DB: dbPath,
    LEAF_TRACES_DIR: tracesDir,
    LEAF_KERNEL_SOCK: socketPath,
    LEAF_ACTOR_ID: actorId,
    LEAF_SESSION_ID: sessionId,
  } = process.env;
  if (!dbPath || !tracesDir || !socketPath || !actorId || !sessionId) {
    process.stderr.write(
      `${JSON.stringify({ level: 'error', msg: 'missing required env vars: LEAF_STATE_DB, LEAF_TRACES_DIR, LEAF_KERNEL_SOCK, LEAF_ACTOR_ID, LEAF_SESSION_ID' })}\n`,
    );
    process.exit(2);
  }
  const numEnv = (k: string): number | undefined => (process.env[k] ? Number(process.env[k]) : undefined);
  const poolMaxTurns = numEnv('LEAF_POOL_MAX_TURNS') ?? 1;
  const sharedEnvOpts = {
    mockSteps: numEnv('LEAF_MOCK_STEPS'),
    reserveCents: numEnv('LEAF_RESERVE_CENTS'),
    actualCents: numEnv('LEAF_ACTUAL_CENTS'),
    stepDelayMs: numEnv('LEAF_STEP_DELAY_MS'),
  };
  if (poolMaxTurns <= 1) {
    const summary = await runTurnLoop({
      dbPath,
      tracesDir,
      socketPath,
      actorId,
      sessionId,
      turnId: process.env.LEAF_TURN_ID,
      ...sharedEnvOpts,
      crashAt: (process.env.LEAF_CRASH_AT as CrashHook | undefined) ?? 'none',
      simulateLlmErrorAtStep: numEnv('LEAF_SIMULATE_LLM_ERROR_AT_STEP'),
      initialBatchSeq: numEnv('LEAF_INITIAL_BATCH_SEQ'),
    });
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    process.exit(summary.status === 'failed' ? 1 : 0);
  }
  await runStandalonePoolLoop({
    dbPath,
    tracesDir,
    socketPath,
    actorId,
    sessionId,
    poolMaxTurns,
    poolIdleExitMs: numEnv('LEAF_POOL_IDLE_EXIT_MS') ?? 300,
    initialBatchSeq: numEnv('LEAF_INITIAL_BATCH_SEQ') ?? 0,
    runTurn: ({ sessionId: turnSessionId, initialBatchSeq, existingStore, existingClient }) =>
      runTurnLoop({
        dbPath,
        tracesDir,
        socketPath,
        actorId,
        sessionId: turnSessionId,
        ...sharedEnvOpts,
        initialBatchSeq,
        existingStore,
        existingClient,
      }),
  });
  process.exit(0);
}

if (isMainModuleUrl(import.meta.url)) {
  void runStandaloneRunnerCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

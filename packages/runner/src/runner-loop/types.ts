import type { HarnessDriverRegistry, HarnessSandboxMode } from '../../../harness/src/index.ts';
import type { PolicyRoleName } from '../../../platform/src/index.ts';
import type { BoundaryClient } from '../boundary-client.ts';
import type { ActorRuntimeMode, AgyCliProcessExecutor, AnyDelegateExecutor, DelegateUsage, EngineHaltAlertEvent } from '../harness-turn-runner.ts';
import type { ActorToolExecutor } from '../host-turn-env.ts';
import type { EmittableCompactHintLevel } from '../pi-core/compact.ts';
import type { ModelProvider, ReasoningEffort, StreamEvent } from '../pi-core/provider.ts';
import type { emitReleaseTurnOutcomeBestEffort } from '../release-turn-outcome.ts';
import type { RuntimeRegistry } from '../runtime-registry.ts';
import type { MidTurnInjectMode } from '../step-inbox-drain.ts';
import type { ReadOnlyLocalStore, ReadOnlyStoreStats } from '../store-ro.ts';
import type { ToolExecutorBridge } from '../tools/executor-bridge.ts';
import type { TurnReleaseObligation } from '../turn-release-reconciler.ts';
import type { TurnTimeoutPolicy } from '../turn-watchdog.ts';
import type { PersistentWorkerLifecycleManager } from '../worker-lifecycle.ts';
import type { ExecdBgListClient } from '../world-bg-tasks.ts';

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
  /** Provider identity and upstream configuration for the controlled Pi proxy. */
  provider?: ModelProvider;
  /** Enforce the same missing-provider gate when simulating a turn. */
  rejectUnconfiguredMockFallback?: boolean;
  /** Optional real tool executor bridge (bash/read/edit/write/post + traces/ CAS spill). */
  toolExecutor?: RunnerToolExecutor;
  /** The host builds the executor only once the Kernel has assigned the actual batch. */
  createToolExecutor?: (taskCwd?: string) => RunnerToolExecutor;
  /** Budget ceiling reserved synchronously before each model call. */
  reserveCents?: number;
  /** Optional initial batch sequence when resuming an existing session. */
  initialBatchSeq?: number;
  /** Optional reused ReadOnlyLocalStore for persistent pool workers (caller owns lifecycle). */
  existingStore?: ReadOnlyLocalStore;
  /** Optional reused connected BoundaryClient for persistent pool workers (caller owns lifecycle). */
  existingClient?: BoundaryClient;
  /** Optional sandboxed ExecdClient / DelegateExecutor for `delegate:<engine>` actors. */
  delegateExecutor?: AnyDelegateExecutor;
  /** Lazily start a private execd only when an API turn needs one. */
  getBundledPiExecutor?: () => Promise<AnyDelegateExecutor>;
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

export type ChatStop = { reason: string; seqs: number[]; issueId?: string | null };

export type RepairBatchResult =
  | { status: 'ok'; sealedCalls: number }
  | { status: 'conflict'; reason: string };

export type MakeSummaryFn = (status: TurnSummary['status'], extra?: Partial<TurnSummary>) => TurnSummary;

export type EmitApiReleaseTurnOutcomeFn = (
  outcomeClass: Parameters<typeof emitReleaseTurnOutcomeBestEffort>[1]['outcomeClass'],
  failureKind?: string | null,
  replyExcerpt?: string | null,
) => Promise<void>;

export interface TurnOutcomeRef {
  lastStatus: TurnSummary['status'];
  lastFailureReason: string | undefined;
}

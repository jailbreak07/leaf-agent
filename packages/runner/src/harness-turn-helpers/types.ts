import type { ExecdDelegateRunParams } from '../../../execd/src/index.ts';
import type { ClassifiedFailure, HarnessEffort, HarnessSandboxMode, UsageSnapshot } from '../../../harness/src/index.ts';
import type { CliDispatchBlock } from '../../../node/src/index.ts';
import type { TurnRuntimeMode } from '../../../platform/src/index.ts';

export type ActorRuntimeMode = TurnRuntimeMode;
export type AgyEffortLevel = HarnessEffort;

export interface AgyCliInvocationRequest {
  prompt?: string; resumeSessionId?: string | null; model?: string;
  effort?: AgyEffortLevel; mode?: 'auto' | 'accept-edits' | 'plan'; extraArgs?: readonly string[];
}

export type AgyParsedEvent =
  | { type: 'session'; sessionId: string; ts?: number; raw?: unknown }
  | { type: 'thinking'; text: string; ts?: number; raw?: unknown }
  | { type: 'text_delta'; text: string; ts?: number; raw?: unknown }
  | { type: 'assistant_text'; text: string; ts?: number; raw?: unknown }
  | { type: 'tool_start'; toolName: string; callId?: string; input?: unknown; ts?: number; raw?: unknown }
  | { type: 'tool_end'; toolName?: string; callId?: string; output?: unknown; isError?: boolean; ts?: number; raw?: unknown }
  | { type: 'usage'; usage: DelegateUsage; scope?: 'step' | 'result'; ts?: number; raw?: unknown }
  | { type: 'result'; text?: string; result?: string; sessionId?: string; usage?: DelegateUsage; isError?: boolean; ts?: number; raw?: unknown }
  | { type: 'error'; message: string; statusCode?: number; code?: string; ts?: number; raw?: unknown }
  | { type: 'account_fatal'; message: string; statusCode?: number; code?: string; ts?: number; raw?: unknown };

export interface NativeCliDriverSpec {
  readonly name: string;
  readonly defaultBin: string;
  buildArgs(req: AgyCliInvocationRequest): string[];
}

export interface AgyCliExecRequest {
  bin: string;
  args: readonly string[];
  stdin?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  killGraceMs?: number;
  onEvent: (ev: AgyParsedEvent) => void;
  onRawActivity?: () => void;
}

export interface AgyCliExecOutcome {
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
  aborted?: boolean;
  stdout?: string;
  stderr: string;
  rawUnstructuredStdout?: string;
  durationMs?: number;
}

export type AgyCliProcessExecutor = (req: AgyCliExecRequest) => Promise<AgyCliExecOutcome>;

export type UsageBillingMode = 'billed' | 'subscription_estimated' | 'local_free';

export type DelegateUsage = { -readonly [K in keyof UsageSnapshot]: UsageSnapshot[K] } & {
  inputTokensIncludesCache?: boolean;
  billingMode?: UsageBillingMode;
  subscriptionEstimatedCents?: number;
};

export interface DelegateAccountFatalInfo {
  reason?: string;
  message?: string;
  errorCode?: string;
  code?: string;
  httpStatus?: number;
  statusCode?: number;
}

export interface DelegateExecutionRequest {
  captureTranscript?: ExecdDelegateRunParams['captureTranscript'];
  controlledPi?: ExecdDelegateRunParams['controlledPi'];
  runId?: string;
  engine: string;
  provider: string;
  model?: string;
  effort?: AgyEffortLevel;
  mode?: 'auto' | 'accept-edits' | 'plan';
  sandboxMode?: HarnessSandboxMode;
  subagents?: boolean;
  prompt: string;
  imageUrls?: readonly string[];
  cwd: string;
  worktreeRoot: string;
  workDir?: string;
  writeScope?: readonly string[];
  sandboxPolicy?: {
    rwBinds?: readonly string[];
    roBinds?: readonly string[];
    readOnlyProjects?: readonly string[];
    denyRead?: readonly string[];
    denyWrite?: readonly string[];
  };
  actorId: string;
  actorKind?: string | null;
  parentId: string | null;
  projectId: string | null;
  sessionId: string;
  turnId: string;
  externalSessionId?: string | null;
  conversationId?: string;
  persistedSessionWatermark?: string | null;
  dispatchGuard?: {
    readonly kernelSockPath?: string;
    readonly turnId?: string;
    readonly leaseEpoch?: number | null;
    readonly expectedContextGeneration?: number | null;
    readonly expectedCompactBoundary?: string | null;
  };
  runtimeEnv?: Record<string, string>;
  delegateAuthEnv?: Record<string, string>;
  seedHomeDir?: string;
  credentialSyncPaths?: readonly string[];
  reauthEpoch?: number | null;
  ephemeralHome?: boolean;
  upstreamProxyUrl?: string;
  runtimeId?: string;
  expectedEffectiveModel?: string | null;
  timeoutMs?: number;
  stalledToolTimeoutMs?: number;
  signal?: AbortSignal;
}

export type PreDispatchAbortReason = 'turn_not_owned' | 'context_compacted_conflict' | CliDispatchBlock;

export interface DelegateExecutionResult {
  exitCode: number | null;
  signal?: NodeJS.Signals | null;
  timedOut?: boolean;
  aborted?: boolean;
  durationMs?: number;
  text: string;
  error?: string;
  stderr?: string;
  externalSessionId?: string | null;
  conversationId?: string;
  usage?: Partial<DelegateUsage> & { contextWindow?: number };
  endedByCtxPost?: boolean;
  accountFatal?: DelegateAccountFatalInfo | null;
  structuredFailure?: ClassifiedFailure | null;
  credentialsWritten?: boolean;
  ephemeralHomeDir?: string;
  persistentHomeDir?: string;
  retainedSessionKey?: string;
  sessionRetained?: boolean;
  runId?: string;
  preDispatchAbortReason?: PreDispatchAbortReason;
  events?: readonly Record<string, unknown>[];
}

export interface DelegatePlanResolution {
  provider: string;
  effectiveModel: string | null;
  usesCustomArgsTemplate: boolean;
  ambiguousModel?: boolean;
  candidateModels?: readonly string[];
}

export interface DelegateExecutor {
  runDelegate(req: DelegateExecutionRequest, onEvent?: (event: unknown) => void, signal?: AbortSignal): Promise<DelegateExecutionResult>;
  steerDelegate?(params: { runId: string; actorId: string; inputId: string; text: string }): Promise<{ ok: boolean; requestId?: string; code?: string; message?: string }>;
  resolveDelegatePlan?(params: {
    provider: string;
    model?: string;
    effort?: AgyEffortLevel;
    sandboxMode?: HarnessSandboxMode;
    cwd?: string;
  }): Promise<DelegatePlanResolution>;
  cancelDelegate?(actorId: string, reason?: string): Promise<unknown>;
  commitDelegateSessionWatermark?(params: {
    actorId: string;
    retentionKey?: string;
    runId?: string;
    expectedPreviousWatermark?: string | null;
    watermark: string | null;
  }): Promise<unknown>;
  evictStaleDelegateSession?(params: {
    actorId: string;
    retentionKey?: string;
    runId?: string;
    expectedPreviousWatermark?: string | null;
  }): Promise<unknown>;
}

export interface ExecdDelegateLike {
  delegateRun(req: DelegateExecutionRequest, onEvent?: (event: unknown) => void, signal?: AbortSignal): Promise<DelegateExecutionResult>;
  delegateSteer?(params: { runId: string; actorId: string; inputId: string; text: string }): Promise<{ ok: boolean; requestId?: string; code?: string; message?: string }>;
  resolveDelegatePlan?(params: {
    provider: string;
    model?: string;
    effort?: AgyEffortLevel;
    sandboxMode?: HarnessSandboxMode;
    cwd?: string;
  }): Promise<DelegatePlanResolution>;
  delegateCancel?(actorId: string, reason?: string): Promise<unknown>;
  commitDelegateSessionWatermark?(params: {
    actorId: string;
    retentionKey?: string;
    runId?: string;
    expectedPreviousWatermark?: string | null;
    watermark: string | null;
  }): Promise<unknown>;
  evictStaleDelegateSession?(params: {
    actorId: string;
    retentionKey?: string;
    runId?: string;
    expectedPreviousWatermark?: string | null;
  }): Promise<unknown>;
}

export type AnyDelegateExecutor = DelegateExecutor | ExecdDelegateLike;

export interface EngineHaltAlertEvent {
  event: 'runner.engine.halted_fatal';
  engine: string;
  actorId: string;
  parentId: string | null;
  reason: string;
  errorCode: string;
  trippedAt: number;
  siblingActorIds: string[];
}

export interface PersistedTurnStep {
  kind: 'thinking' | 'tool';
  text?: string;
  toolName?: string;
  summary?: string;
  detail?: string;
  output?: string;
  callId?: string;
  exitCode?: number;
  status: 'running' | 'done' | 'error';
  ts: number;
  endTs?: number;
}

export interface TurnStepCollectorCheckpoint {
  readonly stepCount: number;
  readonly totalBytes?: number;
  readonly sealedStepCount?: number;
  readonly toolIndexByCallId?: ReadonlyMap<string, number>;
}

export interface TurnStepCollector {
  onThinking(text: string, ts?: number): void;
  onToolStart(toolName: string, detail?: string, callId?: string, ts?: number, summary?: string): void;
  onToolUpdate?(toolName: string | undefined, detail?: string, callId?: string, ts?: number, summary?: string): void;
  onToolEnd(toolName: string, output?: string, isError?: boolean, callId?: string, ts?: number, exitCode?: number): void;
  getSteps(): PersistedTurnStep[];
  reset?(): void;
  checkpoint?(): TurnStepCollectorCheckpoint;
  restore?(checkpoint: TurnStepCollectorCheckpoint): void;
  getStepsSince?(checkpoint: TurnStepCollectorCheckpoint): PersistedTurnStep[];
  getTotalBytes?(): number;
  appendSteps?(extraSteps: readonly PersistedTurnStep[], extraBytes?: number): void;
}

export interface LiveStepEmitterLike {
  emit(ev: { kind: 'tool_start' | 'tool_end' | 'status'; toolName?: string; text?: string; exitCode?: number; meta?: Record<string, unknown> }): void;
  emitDelta(kind: 'thinking' | 'token' | 'tool_stdout', text: string, meta?: Record<string, unknown>): void;
}

export interface ToolLifecycleHooks {
  onStart(toolName: string, callId?: string, detail?: string): void;
  onEnd(toolName?: string, callId?: string): void;
}

export interface PriorAgySessionInfo {
  sessionId: string | null;
  runtimeId: string | null;
  continuationKey?: string | null;
  incompatibleContinuation?: boolean;
  lastTurnAt: number | null;
  compactHandoff?: string | null;
  compactBoundary: string;
  compactSeq?: number;
  lastInputTokens?: number;
  lastCumulativeInputTokens?: number;
  lastContextWindowTokens?: number;
  preemptedUnaddressedSeqs?: number[];
  preemptedHasOwnerInput?: boolean;
}

export interface PriorDelegateSessionInfo {
  sessionId: string | null;
  runtimeId: string | null;
  continuationKey?: string | null;
  incompatibleContinuation?: boolean;
  lastTurnAt: number | null;
  compacted?: boolean;
  compactSeq?: number;
  lastInputTokens?: number;
  lastContextWindowTokens?: number;
  preemptedUnaddressedSeqs?: number[];
  preemptedHasOwnerInput?: boolean;
}

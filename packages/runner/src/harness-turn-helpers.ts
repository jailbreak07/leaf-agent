// Shared types, runtime-mode resolution, step tracking, and live event forwarding
// for @leaf/runner's unified harness-turn-runner.

import {
  buildAgyCliArgs as buildHarnessAgyCliArgs,
  formatAgyStreamJsonInput,
  normalizeAgyModelName,
  normalizeAgyUsage,
  parseAgyStreamLine,
  parseAgyStreamObject,
  type AgyCliArgsRequest,
} from '../../harness/src/index.ts';
import {
  normalizeTurnRuntimeMode,
  resolveTurnExecutionPlan,
  type LeafRuntimePolicy,
  type PolicyEffortLevel,
  type PolicyRoleName,
} from '../../platform/src/index.ts';
import type { ReasoningEffort } from './pi-core/provider-adapter.ts';
import { readRuntimeSettings, resolveSettingsFilePath } from './runtime-settings.ts';
import type { ActorRecord } from './store-ro.ts';
import type {
  ActorRuntimeMode,
  AgyCliExecOutcome,
  AgyCliExecRequest,
  AgyCliInvocationRequest,
  AgyCliProcessExecutor,
  AgyEffortLevel,
  AgyParsedEvent,
  AnyDelegateExecutor,
  DelegateAccountFatalInfo,
  DelegateExecutionRequest,
  DelegateExecutionResult,
  DelegateExecutor,
  DelegatePlanResolution,
  DelegateUsage,
  EngineHaltAlertEvent,
  ExecdDelegateLike,
  LiveStepEmitterLike,
  NativeCliDriverSpec,
  PersistedTurnStep,
  PreDispatchAbortReason,
  PriorAgySessionInfo,
  PriorDelegateSessionInfo,
  ToolLifecycleHooks,
  TurnStepCollector,
  TurnStepCollectorCheckpoint,
  UsageBillingMode,
} from './harness-turn-helpers/types.ts';

export {
  formatAgyStreamJsonInput,
  normalizeAgyModelName as normalizeAgyCliModel,
  normalizeAgyUsage,
  parseAgyStreamLine,
  parseAgyStreamObject,
};
export { normalizeTurnRuntimeMode as normalizeRuntimeMode };
export { readRuntimeSettings, resolveSettingsFilePath };

export type {
  ActorRuntimeMode,
  AgyCliExecOutcome,
  AgyCliExecRequest,
  AgyCliInvocationRequest,
  AgyCliProcessExecutor,
  AgyEffortLevel,
  AgyParsedEvent,
  AnyDelegateExecutor,
  DelegateAccountFatalInfo,
  DelegateExecutionRequest,
  DelegateExecutionResult,
  DelegateExecutor,
  DelegatePlanResolution,
  DelegateUsage,
  EngineHaltAlertEvent,
  ExecdDelegateLike,
  LiveStepEmitterLike,
  NativeCliDriverSpec,
  PersistedTurnStep,
  PreDispatchAbortReason,
  PriorAgySessionInfo,
  PriorDelegateSessionInfo,
  ToolLifecycleHooks,
  TurnStepCollector,
  TurnStepCollectorCheckpoint,
  UsageBillingMode,
};

export {
  formatAgyToolInputDetail,
  formatAgyToolOutputDetail,
  formatUnifiedFileEditPayload,
  nonEmpty,
  resolveAgyToolInputSummary,
  summarizeAgyToolInput,
  summarizeUnifiedFileEdit,
} from './harness-turn-helpers/tool-formatting.ts';

export {
  completedNativeCompaction,
  createTurnStepCollector,
  forwardDelegateEventToLive,
} from './harness-turn-helpers/live-steps.ts';

export {
  createBoundedStderrBuffer,
  createBoundedTextBuffer,
  DEFAULT_TURN_STDERR_MAX_BYTES,
  DEFAULT_TURN_TEXT_MAX_BYTES,
  resolveTurnStderrMaxBytes,
  resolveTurnTextMaxBytes,
  type BoundedStderrBuffer,
  type BoundedTurnTextAccumulator,
} from './harness-turn-helpers/bounded-buffers.ts';

export {
  createBoundedEventLog,
  DEFAULT_TURN_ERROR_MESSAGES_MAX,
  DEFAULT_TURN_EVENT_LOG_MAX_BYTES,
  DEFAULT_TURN_EVENT_LOG_MAX_ENTRIES,
  resolveTurnEventLogLimits,
  type BoundedEventLog,
} from './harness-turn-helpers/bounded-event-log.ts';

export {
  formatAgyInboxPromptItem,
  formatChannelEnvelope,
  formatPreemptResumeNotice,
  formatRecoveryNotice,
  formatShiftRotationNotice,
  isAlreadyChannelEnveloped,
  resolveUploadDir,
  snapshotWorkerTelemetry,
} from './harness-inbox-format.ts';

export {
  augmentDelegateTurnPrompt,
  buildAgyChildEnv,
  buildAgyContinuityHistory,
  buildDelegateResumeRecoveryPrompt,
  buildDelegateRuntimeEnv,
  countActorCompacts,
  detectAccountFatal,
  detectEndedByCtxPost,
  detectStderrAccountFatalNarrow,
  ensurePersistentActorHome,
  extractDelegateUsage,
  extractExternalSessionId,
  findLatestCompactId,
  findPriorAgySession,
  findPriorDelegateSession,
  isContinuationCompatible,
  isPreCompactSessionId,
  isResumeSessionNotFoundFailure,
  isSensitiveHostDaemonEnvKey,
  isSessionInUseFailure,
  normalizeExecutor,
  resolveDelegateWorktreePaths,
  resolveSessionInUseRetryDelayMs,
  waitAbortableMs,
} from './harness-turn-env.ts';

const VALID_AGY_EFFORTS = new Set<string>(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent']);
const VALID_API_REASONING_EFFORTS = new Set<string>(['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function normalizeAgyEffort(raw: unknown): AgyEffortLevel | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return VALID_AGY_EFFORTS.has(v) ? (v as AgyEffortLevel) : undefined;
}

export function normalizeReasoningEffort(raw: unknown): ReasoningEffort | undefined {
  if (typeof raw !== 'string') return undefined;
  const v = raw.trim().toLowerCase();
  return VALID_API_REASONING_EFFORTS.has(v) ? (v as ReasoningEffort) : undefined;
}

export function resolveApiReasoningEffort(
  opts: {
    explicit?: ReasoningEffort;
    roleEffort?: PolicyEffortLevel | (string & {}) | null;
    settingsPath?: string;
    dbPath?: string;
    env?: NodeJS.ProcessEnv;
    settings?: Record<string, unknown>;
  } = {},
): ReasoningEffort | undefined {
  const explicit = normalizeReasoningEffort(opts.explicit);
  if (explicit) return explicit;
  const fromRole = normalizeReasoningEffort(opts.roleEffort);
  if (fromRole) return fromRole;
  const env = opts.env ?? process.env;
  const settings = opts.settings ?? readRuntimeSettings({ settingsPath: opts.settingsPath, dbPath: opts.dbPath, env });
  return normalizeReasoningEffort(settings.reasoningEffort) ?? normalizeReasoningEffort(env.LEAF_REASONING_EFFORT);
}

export function buildAgyCliArgs(req: AgyCliInvocationRequest): string[] {
  const mapped: AgyCliArgsRequest = {
    resumeSessionId: req.resumeSessionId,
    model: req.model,
    effort: req.effort,
    ...(req.mode === 'plan' ? { interactionMode: 'plan' as const } : {}),
    ...(req.mode === 'accept-edits' ? { permissionMode: 'accept_edits' as const } : {}),
    ...(req.mode === 'auto' ? { permissionMode: 'auto' as const } : {}),
    extraArgs: req.extraArgs,
  };
  return buildHarnessAgyCliArgs(mapped);
}

export const AGY_CLI_SPEC: NativeCliDriverSpec = { name: 'agy-cli', defaultBin: 'agy', buildArgs: buildAgyCliArgs };

export function resolveActorRuntimeMode(
  actor: Pick<ActorRecord, 'id' | 'kind' | 'model'>,
  opts: {
    explicit?: ActorRuntimeMode;
    resolvedModel?: string;
    settingsPath?: string;
    dbPath?: string;
    env?: NodeJS.ProcessEnv;
    settings?: Record<string, unknown>;
    policy?: LeafRuntimePolicy | null;
    role?: PolicyRoleName | (string & {}) | null;
  } = {},
): ActorRuntimeMode {
  const env = opts.env ?? process.env;
  const settings = opts.settings ?? readRuntimeSettings({ settingsPath: opts.settingsPath, dbPath: opts.dbPath, env });
  return resolveTurnExecutionPlan({
    actor,
    resolvedModel: opts.resolvedModel,
    explicitRuntimeMode: opts.explicit,
    policy: opts.policy,
    role: opts.role,
    settings,
    env,
  }).runtimeMode;
}

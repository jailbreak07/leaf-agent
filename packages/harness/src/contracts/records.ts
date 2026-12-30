// Dual-stream RawRecord & HarnessEvent contracts, UsageSnapshot, and ArtifactRef seam.

import type { RuntimePermissionMode } from './driver.ts';
import type { ClassifiedFailure } from './failure.ts';

/** Out-of-band / multimodal / computer-use artifact reference seam. */
export interface ArtifactRef {
  readonly id: string;
  readonly kind: 'file' | 'image' | 'screenshot' | 'trace' | 'diff' | 'audio' | 'video' | 'other';
  readonly mimeType?: string;
  readonly path?: string;
  readonly uri?: string;
  readonly sha256?: string;
  readonly sizeBytes?: number;
  readonly summary?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RecordEnvelope {
  /** Native or derived sub-session ID (isolates child threads from root session state). */
  readonly sessionId: string;
  /** Sub-agent lineage within a session (`[]` = root agent). Tool identity is `(agentPath, callId)`. */
  readonly agentPath: readonly string[];
  /** Native turn/span identifier when reported by the harness; never fabricated. */
  readonly spanId?: string;
  /** Strictly monotonically increasing 1-based sequence cursor within a session stream. */
  readonly seq: number;
  /** Unix epoch milliseconds when the adapter ingested the record. */
  readonly receivedAt: number;
}

/** Semantics of a reported usage snapshot: per-step delta, per-turn total, or cumulative session total. */
export type UsageKind = 'step' | 'turn_total' | 'cumulative_session';

export interface UsageSnapshot {
  /** The provider reported a price without token counters. Any accompanying counters are inferred. */
  readonly costOnly?: true;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly totalTokens?: number;
  readonly contextTokens?: number;
  readonly inputTokensIncludesCache?: boolean;
  readonly usageKind?: UsageKind;
  readonly costCents?: number;
}

export interface NormalizedToolInput {
  readonly raw: unknown;
  readonly command?: string;
  readonly cwd?: string;
  readonly filePath?: string;
  readonly oldString?: string;
  readonly newString?: string;
  readonly summary?: string;
}

export interface NormalizedToolOutput {
  readonly raw: unknown;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
  readonly isError?: boolean;
  readonly summary?: string;
  readonly artifacts?: readonly ArtifactRef[];
}

export type TaskType = 'shell' | 'agent' | 'tool' | 'workflow' | 'other';
export type TaskStatus = 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'stopped';

export type RuntimeEventBody =
  | { readonly type: 'session_opened'; readonly externalSessionId: string; readonly resumed: boolean }
  | {
      readonly type: 'config_updated';
      readonly model?: string | null;
      readonly effort?: string | null;
      readonly mode?: string | null;
      readonly agentInitiated: boolean;
    }
  | { readonly type: 'turn_started'; readonly inputId?: string; readonly spontaneous?: boolean }
  // Retract just this attempt's JS string lengths, preserving earlier tool steps.
  | { readonly type: 'stream_reset'; readonly textLength: number; readonly thinkingLength: number }
  | { readonly type: 'thinking_delta'; readonly text: string }
  | { readonly type: 'text_delta'; readonly text: string; readonly provisional?: boolean }
  | {
      readonly type: 'tool_started';
      readonly callId: string;
      readonly toolName: string;
      readonly kind?: string;
      readonly writing?: boolean;
      readonly input?: NormalizedToolInput;
    }
  | {
      readonly type: 'tool_updated';
      readonly callId: string;
      readonly input?: NormalizedToolInput;
      readonly progress?: string;
      readonly keepsSavedCall?: boolean;
    }
  | {
      readonly type: 'tool_ended';
      readonly callId: string;
      readonly toolName?: string;
      readonly output?: NormalizedToolOutput;
    }
  | {
      readonly type: 'task_started';
      readonly taskId: string;
      readonly taskType: TaskType;
      readonly nativeType?: string;
      readonly description?: string;
      readonly toolCallId?: string;
      readonly childSessionId?: string;
      readonly model?: string;
      readonly background?: boolean;
      readonly ambient?: boolean;
    }
  | {
      readonly type: 'task_updated';
      readonly taskId: string;
      readonly status?: TaskStatus;
      readonly background?: boolean;
      readonly description?: string;
      readonly error?: string;
    }
  | {
      readonly type: 'task_ended';
      readonly taskId: string;
      readonly status: 'completed' | 'failed' | 'stopped';
      readonly output?: string;
      readonly summary?: string;
      readonly outputFile?: string;
    }
  | { readonly type: 'artifact_produced'; readonly artifact: ArtifactRef }
  | {
      readonly type: 'usage_updated';
      readonly usage: UsageSnapshot;
      readonly usageKind?: UsageKind;
      readonly contextTokens?: number;
      readonly contextWindow?: number;
      readonly stale?: boolean;
    }
  | { readonly type: 'provider_retry'; readonly attempt?: number; readonly message: string; readonly active: boolean }
  | {
      readonly type: 'compaction_updated';
      readonly phase: 'started' | 'completed' | 'failed' | 'aborted' | 'unknown';
      readonly compactionId?: string;
      readonly requestId?: string;
      readonly trigger?: string;
      readonly reason?: string;
      readonly beforeTokens?: number;
      readonly afterTokens?: number;
    }
  | {
      readonly type: 'turn_ended';
      readonly outcome: 'completed' | 'cancelled' | 'failed';
      readonly failure?: ClassifiedFailure;
      readonly finalText?: string;
    }
  | { readonly type: 'stderr_chunk'; readonly text: string };

export type PermissionOptionPolicy = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface PermissionOption {
  readonly optionId: string;
  readonly label: string;
  readonly policy: PermissionOptionPolicy;
}

export interface QuestionItem {
  readonly id: string;
  readonly title: string;
  readonly options?: readonly string[];
  readonly allowFreeText?: boolean;
  readonly multiSelect?: boolean;
}

export type AppInteractionRequest =
  | {
      readonly kind: 'permission';
      readonly callId: string;
      readonly toolName: string;
      readonly title?: string;
      readonly input?: NormalizedToolInput;
      readonly securityWarning?: string;
      readonly options: readonly PermissionOption[];
    }
  | {
      readonly kind: 'question';
      readonly callId: string;
      readonly prompt: string;
      readonly questions: readonly QuestionItem[];
    };

export type AppInteractionReply =
  | {
      readonly kind: 'permission';
      readonly decision: 'approved' | 'denied' | 'cancelled';
      readonly optionId?: string;
      readonly denialFeedback?: string;
    }
  | {
      readonly kind: 'question';
      readonly decision: 'answered' | 'skipped' | 'cancelled';
      readonly answers?: Readonly<Record<string, string | readonly string[]>>;
    };

export type ControlRequestBody =
  | { readonly op: 'prompt'; readonly inputId: string; readonly text: string; readonly artifacts?: readonly ArtifactRef[] }
  | { readonly op: 'steer'; readonly inputId: string; readonly text: string }
  | { readonly op: 'queue'; readonly inputId: string; readonly text: string }
  | { readonly op: 'withdraw'; readonly inputId: string }
  | { readonly op: 'abort'; readonly reason: 'stop' | 'close' | 'steer' }
  | { readonly op: 'stop_task'; readonly taskId: string }
  | { readonly op: 'set_permission_mode'; readonly mode: RuntimePermissionMode }
  | { readonly op: 'dispose' }
  | { readonly op: 'app_interaction'; readonly interaction: AppInteractionRequest };

export type ControlResponseStatusCode =
  | 'busy'
  | 'closed'
  | 'unsupported'
  | 'not_queued'
  | 'unreachable'
  | 'no_active_turn'
  | 'invalid';

export type ControlResponseBody =
  | { readonly status: 'accepted'; readonly data?: unknown }
  | {
      readonly status: 'rejected';
      readonly code: ControlResponseStatusCode;
      readonly message: string;
      readonly failure?: ClassifiedFailure;
    }
  | { readonly status: 'answered'; readonly reply: AppInteractionReply }
  | {
      readonly status: 'exited';
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly failure?: ClassifiedFailure;
    };

export interface FrameRecord extends RecordEnvelope {
  readonly kind: 'frame';
  readonly frameType: string;
  readonly native: unknown;
  readonly events: readonly RuntimeEventBody[];
  readonly elided?: true;
}

export interface RequestRecord extends RecordEnvelope {
  readonly kind: 'request';
  readonly id: string;
  readonly direction: 'toRuntime' | 'toApp';
  readonly body: ControlRequestBody;
}

export interface ResponseRecord extends RecordEnvelope {
  readonly kind: 'response';
  readonly requestId: string;
  readonly body: ControlResponseBody;
}

export type RawRecord = FrameRecord | RequestRecord | ResponseRecord;
export type HarnessEvent = RuntimeEventBody & RecordEnvelope & { readonly elided?: true };

export function validContextWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function emptyUsageSnapshot(): UsageSnapshot {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    contextTokens: 0,
  };
}

const safeNonNegToken = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(v)) : 0;

const safeNonNegCost = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * 1e6) / 1e6 : undefined;

export function computeUsageTotalTokens(usage: UsageSnapshot): number {
  if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(usage.totalTokens));
  }
  const inputTokens = safeNonNegToken(usage.inputTokens);
  const outputTokens = safeNonNegToken(usage.outputTokens);
  const thinkingTokens = safeNonNegToken(usage.thinkingTokens);
  const cacheRead = safeNonNegToken(usage.cacheReadTokens);
  const cacheWrite = safeNonNegToken(usage.cacheWriteTokens);
  const contextTokens = safeNonNegToken(usage.contextTokens);
  const isSubsetCache =
    usage.inputTokensIncludesCache === true
      ? true
      : usage.inputTokensIncludesCache === false
        ? false
        : contextTokens > 0 &&
          cacheRead > 0 &&
          contextTokens <= inputTokens + cacheWrite;
  const inputPart = isSubsetCache
    ? Math.max(inputTokens, cacheRead + cacheWrite, contextTokens)
    : inputTokens + cacheRead + cacheWrite;
  return inputPart + outputTokens + thinkingTokens;
}

export function addUsageSnapshots(base: UsageSnapshot, delta: UsageSnapshot): UsageSnapshot {
  const inputTokens = safeNonNegToken(base.inputTokens) + safeNonNegToken(delta.inputTokens);
  const outputTokens = safeNonNegToken(base.outputTokens) + safeNonNegToken(delta.outputTokens);
  const thinkingTokens = safeNonNegToken(base.thinkingTokens) + safeNonNegToken(delta.thinkingTokens);
  const cacheReadTokens = safeNonNegToken(base.cacheReadTokens) + safeNonNegToken(delta.cacheReadTokens);
  const cacheWriteTokens = safeNonNegToken(base.cacheWriteTokens) + safeNonNegToken(delta.cacheWriteTokens);
  const deltaTotal = computeUsageTotalTokens(delta);
  const totalTokens = computeUsageTotalTokens(base) + deltaTotal;
  const deltaCtx = safeNonNegToken(delta.contextTokens);
  const baseCtx = safeNonNegToken(base.contextTokens);
  const contextTokens = deltaCtx > 0 ? deltaCtx : (baseCtx > 0 ? baseCtx : undefined);
  const inputTokensIncludesCache = delta.inputTokensIncludesCache ?? base.inputTokensIncludesCache;
  const usageKind = delta.usageKind ?? base.usageKind;
  const baseCost = safeNonNegCost(base.costCents);
  const deltaCost = safeNonNegCost(delta.costCents);
  const costCents =
    baseCost !== undefined || deltaCost !== undefined
      ? Math.round(((baseCost ?? 0) + (deltaCost ?? 0)) * 1e6) / 1e6
      : undefined;

  const baseHasPrompt =
    safeNonNegToken(base.inputTokens) > 0 ||
    safeNonNegToken(base.cacheReadTokens) > 0 ||
    safeNonNegToken(base.cacheWriteTokens) > 0;
  const deltaHasPrompt =
    safeNonNegToken(delta.inputTokens) > 0 ||
    safeNonNegToken(delta.cacheReadTokens) > 0 ||
    safeNonNegToken(delta.cacheWriteTokens) > 0;
  const inputTokensIncludesCache =
    base.inputTokensIncludesCache === delta.inputTokensIncludesCache
      ? delta.inputTokensIncludesCache
      : base.inputTokensIncludesCache === undefined || !baseHasPrompt
        ? delta.inputTokensIncludesCache
        : delta.inputTokensIncludesCache === undefined || !deltaHasPrompt
          ? base.inputTokensIncludesCache
          : undefined;

  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(typeof inputTokensIncludesCache === 'boolean' ? { inputTokensIncludesCache } : {}),
    ...(usageKind !== undefined ? { usageKind } : {}),
    ...(costCents !== undefined ? { costCents } : {}),
  };
}

/**
 * Computes per-turn delta usage against a pre-turn snapshot of the same scope
 * on warm-reused persistent sessions (preventing O(N^2) cumulative billing inflation).
 * - Additive counters are differenced and clamped at 0.
 * - Point-in-time `contextTokens` is NEVER subtracted and NEVER accumulated.
 * - `cumulative_session` snapshots are returned untouched so downstream cumulative accounting does not double-subtract.
 */
export function subtractUsageSnapshots(
  current: UsageSnapshot,
  baseline: UsageSnapshot | null | undefined,
  opts?: { readonly contextTokens?: number; readonly preserveUnchangedContext?: boolean },
): UsageSnapshot {
  if (!baseline || current.usageKind === 'cumulative_session') {
    return opts?.contextTokens !== undefined ? { ...current, contextTokens: opts.contextTokens } : current;
  }
  const inputTokens = Math.max(0, current.inputTokens - baseline.inputTokens);
  const outputTokens = Math.max(0, current.outputTokens - baseline.outputTokens);
  const thinkingTokens =
    current.thinkingTokens !== undefined
      ? Math.max(0, current.thinkingTokens - (baseline.thinkingTokens ?? 0))
      : undefined;
  const cacheReadTokens =
    current.cacheReadTokens !== undefined
      ? Math.max(0, current.cacheReadTokens - (baseline.cacheReadTokens ?? 0))
      : undefined;
  const cacheWriteTokens =
    current.cacheWriteTokens !== undefined
      ? Math.max(0, current.cacheWriteTokens - (baseline.cacheWriteTokens ?? 0))
      : undefined;
  const totalTokens =
    current.totalTokens !== undefined
      ? Math.max(0, current.totalTokens - (baseline.totalTokens ?? computeUsageTotalTokens(baseline)))
      : undefined;
  const rawCostDelta =
    current.costCents !== undefined
      ? Math.max(0, current.costCents - (baseline.costCents ?? 0))
      : undefined;
  const costCents =
    rawCostDelta !== undefined ? Math.round(rawCostDelta * 1e6) / 1e6 : undefined;
  const contextTokens =
    opts?.contextTokens !== undefined
      ? opts.contextTokens
      : opts?.preserveUnchangedContext === false
        ? undefined
        : current.contextTokens;
  return {
    inputTokens,
    outputTokens,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(typeof current.inputTokensIncludesCache === 'boolean'
      ? { inputTokensIncludesCache: current.inputTokensIncludesCache }
      : {}),
    ...(current.usageKind !== undefined ? { usageKind: current.usageKind } : {}),
    ...(costCents !== undefined ? { costCents } : {}),
  };
}

/** Deterministic, collision-free composite key for `(agentPath, callId)` tool isolation. */
export function makeToolCallKey(agentPath: readonly string[], callId: string): string {
  return JSON.stringify([agentPath, callId]);
}

// Core folded session state types, bounded text/artifact accumulators, and phase/scope helpers.

import type { ClassifiedFailure } from '../../contracts/failure.ts';
import {
  emptyUsageSnapshot,
  type ArtifactRef,
  type NormalizedToolInput,
  type TaskStatus,
  type TaskType,
  type UsageSnapshot,
} from '../../contracts/records.ts';
import type {
  AgentPhase,
  ContextUsageSnapshot,
  HarnessStatus,
  SessionLifecycleState,
  SessionUsageReport,
  TurnLifecycleState,
} from '../../contracts/session.ts';
import type { HarnessEvent, RawRecord } from '../../contracts/records.ts';

export const DEFAULT_MAX_FOLD_CHECKPOINTS = 64;
export const MAX_FOLDED_ARTIFACTS = 256;
export const MAX_FOLDED_TEXT_CHARS = 4 * 1024 * 1024;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

function sliceCharsHeadSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  let end = maxChars;
  if (end > 0 && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function sliceCharsTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return '';
  let start = text.length - maxChars;
  if (start > 0 && isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))) {
    start += 1;
  }
  return text.slice(start);
}

export function appendBoundedFoldText(
  existing: string,
  delta: string,
  maxChars = MAX_FOLDED_TEXT_CHARS,
): string {
  if (!delta) return existing;
  if (existing.length + delta.length <= maxChars) return existing + delta;
  const effectiveMax = Math.max(64, Math.floor(maxChars));
  const headCap = Math.min(256 * 1024, Math.floor(effectiveMax / 4));
  const tailCap = Math.max(32, effectiveMax - headCap);
  const combined = existing + delta;
  const head = sliceCharsHeadSafe(combined, headCap);
  const tail = sliceCharsTailSafe(combined, tailCap);
  return `${head}${tail}`;
}

export function appendBoundedFoldArtifacts(
  existing: readonly ArtifactRef[],
  incoming: readonly ArtifactRef[],
  maxArtifacts = MAX_FOLDED_ARTIFACTS,
): readonly ArtifactRef[] {
  if (incoming.length === 0) return existing;
  const effectiveMax = Math.max(1, Math.floor(maxArtifacts));
  const combined = [...existing, ...incoming];
  return combined.length <= effectiveMax ? combined : combined.slice(combined.length - effectiveMax);
}

export interface ActiveToolCall {
  readonly key: string;
  readonly callId: string;
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly toolName: string;
  readonly kind?: string;
  readonly writing?: boolean;
  readonly input?: NormalizedToolInput;
  readonly progress?: string;
  readonly startedAtSeq: number;
  readonly startedAtMs: number;
}

export interface ActiveBackgroundTask {
  readonly key: string;
  readonly taskId: string;
  readonly sessionId: string;
  readonly agentPath: readonly string[];
  readonly taskType: TaskType;
  readonly nativeType?: string;
  readonly status: TaskStatus;
  readonly description?: string;
  readonly toolCallId?: string;
  readonly childSessionId?: string;
  readonly model?: string;
  readonly background?: boolean;
  readonly ambient?: boolean;
  readonly startedAtSeq: number;
  readonly startedAtMs: number;
}

export interface ScopeUsageAccumulator {
  readonly total: UsageSnapshot;
  readonly turnBase: UsageSnapshot;
  readonly hasStepInTurn: boolean;
}

export interface FoldedSessionState {
  readonly rootSessionId: string;
  readonly externalSessionId: string | null;
  readonly resumed: boolean;
  readonly lifecycle: SessionLifecycleState;
  readonly turnState: TurnLifecycleState;
  readonly phase: AgentPhase;
  readonly sinceSeq: number;
  readonly lastSeq: number;
  readonly lastEventAt: number;
  readonly activeInputId?: string;
  readonly turnCount: number;
  readonly lastTurnOutcome?: 'completed' | 'cancelled' | 'failed';
  readonly lastFailure?: ClassifiedFailure;
  readonly model: string | null;
  readonly effort: string | null;
  readonly permissionMode: string | null;
  readonly usage: SessionUsageReport;
  readonly usageScopes?: Readonly<Record<string, ScopeUsageAccumulator>>;
  readonly contextUsage: ContextUsageSnapshot | null;
  readonly activeTools: Readonly<Record<string, ActiveToolCall>>;
  readonly completedToolsCount: number;
  readonly activeTasks: Readonly<Record<string, ActiveBackgroundTask>>;
  readonly activeBackgroundTasks: number;
  readonly artifacts: readonly ArtifactRef[];
  readonly finalText: string;
  readonly thinkingText: string;
  readonly retrying: boolean;
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
}

export interface FoldCheckpoint {
  readonly seq: number;
  readonly state: FoldedSessionState;
}

export interface FoldCheckpointStore {
  applyEvent(event: HarnessEvent): FoldedSessionState;
  applyRecord(record: RawRecord): FoldedSessionState;
  snapshot(): FoldCheckpoint;
  saveCheckpoint(): FoldCheckpoint;
  getCheckpointAtOrBefore(seq: number): FoldCheckpoint;
  checkpointCount(): number;
}

export function createInitialFoldedState(rootSessionId: string, nowMs = 0): FoldedSessionState {
  return {
    rootSessionId, externalSessionId: null, resumed: false,
    lifecycle: 'idle', turnState: 'idle', phase: 'idle',
    sinceSeq: 0, lastSeq: 0, lastEventAt: nowMs, turnCount: 0,
    model: null, effort: null, permissionMode: null,
    usage: { root: emptyUsageSnapshot(), withChildren: emptyUsageSnapshot() },
    usageScopes: {},
    contextUsage: null, activeTools: {}, completedToolsCount: 0,
    activeTasks: {}, activeBackgroundTasks: 0,
    artifacts: [], finalText: '', thinkingText: '', retrying: false,
    exitCode: null, exitSignal: null,
  };
}

export function isRootScope(sessionId: string, agentPath: readonly string[], rootSessionId: string): boolean {
  return sessionId === rootSessionId && agentPath.length === 0;
}

export function withPhase(state: FoldedSessionState, phase: AgentPhase, seq: number): FoldedSessionState {
  const prev = state.phase;
  const same =
    typeof prev === 'string' && typeof phase === 'string'
      ? prev === phase
      : typeof prev === 'object' &&
          typeof phase === 'object' &&
          prev.tool === phase.tool &&
          prev.callId === phase.callId &&
          prev.writing === phase.writing;
  return same ? state : { ...state, phase, sinceSeq: seq };
}

export function selectHarnessStatus(state: FoldedSessionState): HarnessStatus {
  return {
    state: state.lifecycle,
    turnState: state.turnState,
    phase: state.phase,
    sinceSeq: state.sinceSeq,
    lastEventAt: state.lastEventAt,
    activeBackgroundTasks: state.activeBackgroundTasks,
    ...(state.activeInputId !== undefined ? { activeInputId: state.activeInputId } : {}),
    ...(state.lastTurnOutcome !== undefined ? { lastTurnOutcome: state.lastTurnOutcome } : {}),
    ...(state.lastFailure !== undefined ? { lastFailure: state.lastFailure } : {}),
  };
}

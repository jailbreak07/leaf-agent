import type { NativeTranscriptReader } from '../../../platform/src/index.ts';
// HarnessSessionSpi vs HarnessSession public API separation, deliver(), turn lifecycle, and controls.

import type { ArtifactRef, HarnessCapabilities, RuntimePermissionMode } from './driver.ts';
import type { ClassifiedFailure } from './failure.ts';
import type {
  AppInteractionReply,
  AppInteractionRequest,
  ControlResponseStatusCode,
  HarnessEvent,
  RawRecord,
  UsageSnapshot,
} from './records.ts';

export interface QueryResult<T> {
  readonly value: T;
  readonly seq: number;
}

export type SessionLifecycleState = 'idle' | 'running' | 'exited';

export type TurnLifecycleState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'cancelled'
  | 'failed';

export type AgentPhase =
  | 'idle'
  | 'waiting_model'
  | 'thinking'
  | 'responding'
  | 'compacting'
  | { readonly tool: string; readonly callId: string; readonly writing?: boolean };

export interface HarnessStatus {
  readonly state: SessionLifecycleState;
  readonly turnState: TurnLifecycleState;
  readonly phase: AgentPhase;
  readonly sinceSeq: number;
  readonly lastEventAt: number;
  readonly activeBackgroundTasks: number;
  readonly activeInputId?: string;
  readonly lastTurnOutcome?: 'completed' | 'cancelled' | 'failed';
  readonly lastFailure?: ClassifiedFailure;
}

export interface ContextUsageSnapshot {
  readonly used: number;
  readonly window: number;
  readonly stale?: boolean;
}

export interface SessionUsageReport {
  readonly root: UsageSnapshot;
  readonly withChildren: UsageSnapshot;
}

export interface PromptInput {
  readonly inputId?: string;
  readonly text: string;
  readonly artifacts?: readonly ArtifactRef[];
  readonly signal?: AbortSignal;
}

export type ResolvedPromptInput = Required<Pick<PromptInput, 'inputId' | 'text'>> &
  Omit<PromptInput, 'inputId' | 'text'>;

export interface SteerInput {
  readonly inputId: string;
  readonly text: string;
  readonly artifacts?: readonly ArtifactRef[];
}

export interface QueueInput {
  readonly inputId: string;
  readonly text: string;
  readonly artifacts?: readonly ArtifactRef[];
}

export type CancelReason = 'stop' | 'close' | 'steer';

export type DeliverWhen = 'now' | 'after_turn' | 'when_idle' | 'interrupt';

export interface DeliverOptions extends PromptInput {
  readonly when?: DeliverWhen;
  /** Max time to wait for active root tool calls to wind down in `interrupt` mode (default 2000ms). */
  readonly maxWaitForToolsMs?: number;
  /** Max time to wait for an interrupted active turn to settle after cancellation before reclaiming/rejecting (default `2 * cancelGraceMs`). */
  readonly maxWaitForSettleMs?: number;
}

export type DeliverOutcome =
  | {
      readonly landed: 'prompted' | 'steered' | 'queued' | 'interrupted_and_prompted';
      readonly inputId: string;
      readonly carries?: readonly string[];
    }
  | {
      readonly landed: 'rejected';
      readonly code: ControlResponseStatusCode | 'sealed' | 'cancelled';
      readonly message: string;
      readonly inputId?: string;
    };

export interface ControlOutcome {
  readonly ok: boolean;
  readonly code?: ControlResponseStatusCode | 'cancelled';
  readonly message?: string;
  readonly failure?: ClassifiedFailure;
  readonly requestId: string;
}

/** Interactive permission approval or user-question handler with AbortSignal propagation. */
export type InteractionHandler = (
  request: AppInteractionRequest,
  signal: AbortSignal,
) => Promise<AppInteractionReply>;

export interface ReplayGapInfo {
  readonly requestedAfterSeq: number;
  readonly evictedThroughSeq: number;
  readonly firstRetainedSeq: number | null;
  readonly highWaterSeq: number;
}

export interface RawSubscribeOptions {
  readonly afterSeq?: number;
  readonly onGap?: (gap: ReplayGapInfo) => void;
}

export interface EventSubscribeOptions {
  readonly afterSeq?: number;
  readonly coalesceTextMs?: number;
  readonly onGap?: (gap: ReplayGapInfo) => void;
}

/** Read-only view shared with drivers that also support standalone replay. */
export interface RawRecordReplay {
  records(): readonly RawRecord[];
  checkReplayGap(afterSeq: number, highWater: number): ReplayGapInfo | null;
  sliceAfter(afterSeq: number, highWater: number): readonly RawRecord[];
}

/** Low-level driver SPI: optional methods express driver capabilities directly. */
export interface HarnessSessionSpi {
  /** Read the current session before disposal, independently of replay retention. */
  readonly readTranscript?: NativeTranscriptReader;
  readonly driverId: string;
  /** Called once after the kernel has consumed any records from open(). */
  useKernelReplay?(replay: RawRecordReplay): void;
  /** One-shot process shutdown, independent of session disposal. */
  whenTurnExited?(): Promise<void>;
  /** Immutable kernel root session identifier pinned at SPI construction (distinct from mutable externalSessionId). */
  readonly rootSessionId?: string;
  readonly externalSessionId: string | null;
  readonly capabilities: HarnessCapabilities;
  /** Optional OS process ID of the underlying persistent CLI child process. */
  readonly pid?: number | null;
  /** Optional live count of active non-ambient background tasks reported directly by the runtime. */
  readonly activeBackgroundTasks?: number;
  prompt(input: ResolvedPromptInput): Promise<ControlOutcome>;
  steer?(input: SteerInput): Promise<ControlOutcome>;
  queue(input: QueueInput): Promise<ControlOutcome>;
  withdraw?(inputId: string): Promise<ControlOutcome>;
  abort(reason?: CancelReason): Promise<ControlOutcome>;
  stopTask?(taskId: string): Promise<ControlOutcome>;
  setPermissionMode?(mode: RuntimePermissionMode): Promise<ControlOutcome>;
  setInteractionHandler(handler: InteractionHandler | null): void;
  subscribeRaw(observer: (record: RawRecord) => void, opts?: RawSubscribeOptions): () => void;
  records(): readonly RawRecord[];
  dispose(): Promise<void>;
}

/** Public session API consumed by runner, execd, and gateway (wrapped by HarnessSessionKernel). */
export interface HarnessSession extends HarnessSessionSpi {
  readonly activeBackgroundTasks: number;
  stopTask(taskId: string): Promise<ControlOutcome>;
  events(observer: (event: HarnessEvent) => void, opts?: EventSubscribeOptions): () => void;
  deliver(options: DeliverOptions): Promise<DeliverOutcome>;
  status(): QueryResult<HarnessStatus>;
  model(): QueryResult<string | null>;
  effort(): QueryResult<string | null>;
  usage(): QueryResult<SessionUsageReport>;
  contextUsage(): QueryResult<ContextUsageSnapshot | null>;
}

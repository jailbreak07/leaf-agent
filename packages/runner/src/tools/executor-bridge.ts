// Executor bridge connecting pi-core ToolBatchState, built-in tools, traces/ zstd CAS spill,
// and leaf-kernel boundary.commit payloads (messages, traces, outboundInbox).

import crypto from 'node:crypto';
import { DEFAULT_MAX_INLINE_TOOL_BYTES, redactSecrets } from '../../../platform/src/index.ts';
import type {
  BoundaryTraceInput,
  InboxPostInput,
  WaitRegisterInput,
} from '../../../kernel/src/protocol/types.ts';
import { writeTraceBlobAtomic } from '../../../kernel/src/store/cas.ts';
import {
  finishToolCall,
  interruptToolBatch,
  startToolCall,
  type ToolBatchState,
  type ToolCallSpec,
  type ToolResultRecord,
} from '../pi-core/calls.ts';
import {
  executeBuiltinTool,
  type ToolRuntimeContext,
} from './builtin-tools.ts';

const DAY_MS = 86_400_000;

export { DEFAULT_MAX_INLINE_TOOL_BYTES };
export const DEFAULT_TRACE_RETENTION_DAYS = 14;

export { writeTraceBlobAtomic };

export interface ToolExecutorBridgeOptions {
  /** Path to workspace `traces/` CAS directory. */
  tracesDir: string;
  /** Runtime context for built-in tools (worktreeRoot, writeScope, SandboxDriver, actorId). */
  runtime: ToolRuntimeContext;
  /** Threshold in UTF-8 bytes above which tool output is truncated inline and spilled to traces/ CAS. */
  maxInlineBytes?: number;
  /** Retention window in days for spilled toolN traces (default: 14). */
  traceRetentionDays?: number;
  /** Optional explicit expiration timestamp override (ms since epoch, or null for no expiry). */
  traceExpiresAt?: number | null;
  /** Spill every tool output to traces/ CAS regardless of size (default: false). */
  alwaysSpillToCas?: boolean;
  /** Starting numeric sequence for allocated `tool<N>` IDs (default: 1). */
  initialToolSeq?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

export interface ExecutedToolOutcome {
  record: ToolResultRecord;
  /** Present when full output was spilled to traces/ CAS and must be indexed in boundary.commit. */
  trace?: BoundaryTraceInput;
  /** Redacted tool output before the model-facing inline limit. */
  fullOutput?: string;
  /** Outbound inbox messages emitted by `post`. */
  outboundInbox: InboxPostInput[];
  /** Wait registrations emitted by `post({ waits })`. */
  waits?: WaitRegisterInput[];
  /** Optional next-step hint emitted by `post({ next })`. */
  next?: string;
  /** True when `post({ end: true })` requested ending the turn. */
  endTurn: boolean;
}

let globalToolCounter = 0;

export class ToolExecutorBridge {
  readonly tracesDir: string;
  readonly runtime: ToolRuntimeContext;
  readonly maxInlineBytes: number;
  readonly traceRetentionDays: number;
  readonly traceExpiresAt?: number | null;
  readonly alwaysSpillToCas: boolean;
  private readonly explicitSeqMode: boolean;
  private readonly instancePrefix: string;
  private nextToolSeq: number;
  private readonly now: () => number;

  constructor(opts: ToolExecutorBridgeOptions) {
    this.tracesDir = opts.tracesDir;
    this.runtime = opts.runtime;
    this.maxInlineBytes = Math.max(64, opts.maxInlineBytes ?? DEFAULT_MAX_INLINE_TOOL_BYTES);
    this.traceRetentionDays = opts.traceRetentionDays ?? DEFAULT_TRACE_RETENTION_DAYS;
    this.traceExpiresAt = opts.traceExpiresAt;
    this.alwaysSpillToCas = opts.alwaysSpillToCas ?? false;
    this.explicitSeqMode = opts.initialToolSeq !== undefined;
    this.instancePrefix = String(crypto.randomInt(100_000_000, 999_999_999));
    this.nextToolSeq = Math.max(1, opts.initialToolSeq ?? 1);
    this.now = opts.now ?? Date.now;
  }

  allocateToolId(): string {
    if (this.explicitSeqMode) {
      const id = `tool${this.nextToolSeq}`;
      this.nextToolSeq += 1;
      return id;
    }
    globalToolCounter += 1;
    const seqPart = String(globalToolCounter).padStart(4, '0');
    return `tool${this.instancePrefix}${seqPart}`;
  }

  async executeCall(
    batch: ToolBatchState,
    spec: ToolCallSpec,
    signal?: AbortSignal,
  ): Promise<ExecutedToolOutcome> {
    const toolId = this.allocateToolId();
    startToolCall(batch, spec, toolId, this.now());

    if (signal?.aborted) {
      const reason = typeof signal.reason === 'string' ? signal.reason : 'interrupted';
      interruptToolBatch(batch, reason);
      const record = finishToolCall(batch, spec.callId, {
        text: '',
        isError: true,
        interrupted: true,
        interruptReason: reason,
      });
      return { record, outboundInbox: [], endTurn: false };
    }

    let rawResult;
    try {
      rawResult = await executeBuiltinTool(spec.tool, spec.args, this.runtime, signal);
    } catch (err) {
      const record = finishToolCall(batch, spec.callId, {
        text: redactSecrets(err instanceof Error ? err.message : String(err)),
        isError: true,
        unknown: true,
      });
      return { record, outboundInbox: [], endTurn: false };
    }

    const sanitizedText = redactSecrets(rawResult.text);
    const rawBytes = Buffer.byteLength(sanitizedText, 'utf8');
    const shouldSpill = this.alwaysSpillToCas || rawBytes > this.maxInlineBytes;

    let trace: BoundaryTraceInput | undefined;
    if (shouldSpill) {
      const written = writeTraceBlobAtomic(this.tracesDir, sanitizedText);
      const nowMs = this.now();
      const expiresAt =
        this.traceExpiresAt !== undefined
          ? this.traceExpiresAt
          : this.traceRetentionDays > 0
            ? nowMs + this.traceRetentionDays * DAY_MS
            : null;
      trace = {
        id: toolId,
        sha256: written.sha256,
        bytes: written.bytes,
        compressedBytes: written.compressedBytes,
        codec: written.codec,
        expiresAt,
        pinned: false,
      };
    }

    const record = finishToolCall(batch, spec.callId, {
      text: sanitizedText,
      isError: rawResult.isError,
      exitCode: rawResult.exitCode,
      backgrounded: rawResult.backgrounded,
      taskId: rawResult.taskId,
      interrupted: rawResult.interrupted,
      interruptReason: rawResult.interruptReason,
      maxBytes: shouldSpill ? this.maxInlineBytes : undefined,
    });

    return {
      record,
      trace,
      ...(record.meta.truncated ? { fullOutput: sanitizedText } : {}),
      outboundInbox: rawResult.outboundInbox ?? [],
      ...(rawResult.waits && rawResult.waits.length > 0 ? { waits: rawResult.waits } : {}),
      ...(rawResult.next !== undefined ? { next: rawResult.next } : {}),
      endTurn: rawResult.endTurn === true,
    };
  }
}

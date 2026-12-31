// Deterministic in-process MockHarnessDriver implementing HarnessDriver.
// Compatible with `mock/*` models and `LEAF_TEST_FORCE_DRIVER=mock`; supports scripted/echo responses,
// multi-turn resume, tool call simulation, cancellation, queue/withdraw, and usage reporting.

import { randomUUID } from 'node:crypto';
import { estimateTokens } from '../../../platform/src/token-estimate.ts';
import {
  assertSupportedOpenOptions, type DriverInstallation, type HarnessCapabilities, type HarnessDriver,
  type HarnessOpenOptions, type RuntimePermissionMode,
} from '../contracts/driver.ts';
import { classifyFailure, type FailureClassificationInput } from '../contracts/failure.ts';
import type {
  ControlRequestBody, ControlResponseBody, RawRecord, RuntimeEventBody, UsageSnapshot,
} from '../contracts/records.ts';
import type {
  CancelReason, ControlOutcome, HarnessSessionSpi, InteractionHandler, QueueInput,
  RawSubscribeOptions, ResolvedPromptInput,
} from '../contracts/session.ts';

export interface MockToolCallScript {
  readonly callId?: string;
  readonly toolName: string;
  readonly input?: unknown;
  readonly output?: unknown;
  readonly isError?: boolean;
  readonly writing?: boolean;
  readonly delayMs?: number;
}

export interface MockTurnScript {
  readonly text?: string;
  readonly chunks?: readonly string[];
  readonly thinking?: string;
  readonly toolCalls?: readonly MockToolCallScript[];
  readonly usage?: Partial<UsageSnapshot>;
  readonly contextWindow?: number;
  readonly delayMs?: number;
  readonly error?: string | FailureClassificationInput;
}

export interface MockTurnContext {
  readonly sessionId: string;
  readonly turnIndex: number;
  readonly prompt: string;
  readonly model: string;
  readonly history: readonly string[];
}

export type MockTurnResponder = (ctx: MockTurnContext) => MockTurnScript | Promise<MockTurnScript>;

export interface MockHarnessDriverOptions {
  readonly id?: string;
  readonly scripts?: readonly MockTurnScript[];
  readonly responder?: MockTurnResponder;
  readonly defaultDelayMs?: number;
  readonly defaultContextWindow?: number;
}

export const MOCK_DRIVER_CAPABILITIES: HarnessCapabilities = {
  transport: 'in-process', supportsResume: true, supportsFork: true, supportsSteer: 'cancel_resend',
  supportsInteractiveApprovals: true, supportsUserQuestions: true, supportsArtifacts: true,
  supportsLiveModelSwitch: true, supportsLiveEffortSwitch: true, supportsLivePermissionSwitch: true,
  supportsNativeSandbox: false,
  attribution: 'attributed', queue: { durable: false }, refusedOptions: {},
  resumeSemantics: { systemPrompt: 'immediate', model: 'immediate', cwdEnforced: false },
};

export function isMockDriverRequested(opts: { readonly model?: string | null; readonly env?: NodeJS.ProcessEnv } = {}): boolean {
  const model = opts.model?.trim().toLowerCase() ?? '';
  if (model === 'mock' || model.startsWith('mock/')) return true;
  const env = opts.env ?? process.env;
  const forced = env.LEAF_TEST_FORCE_DRIVER?.trim().toLowerCase() ?? '';
  return forced === 'mock' || forced === 'mock-driver' || forced === 'in-process';
}

interface StoredMockSession { turnCount: number; readonly history: string[]; }
interface ActiveMockTurn {
  readonly inputId: string;
  cancelled: boolean;
  readonly abortController: AbortController;
  readonly donePromise: Promise<void>;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal.aborted);
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(true); }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

class MockHarnessSessionSpi implements HarnessSessionSpi {
  readonly driverId: string;
  readonly externalSessionId: string;
  readonly capabilities = MOCK_DRIVER_CAPABILITIES;

  private readonly state: StoredMockSession;
  private readonly model: string;
  private readonly scripts: readonly MockTurnScript[];
  private readonly responder?: MockTurnResponder;
  private readonly defaultDelayMs: number;
  private readonly defaultContextWindow: number;

  private seq = 0;
  private disposed = false;
  private readonly retained: RawRecord[] = [];
  private readonly observers = new Set<(rec: RawRecord) => void>();
  private readonly pendingQueue: QueueInput[] = [];
  private activeTurn: ActiveMockTurn | null = null;
  private interactionHandler: InteractionHandler | null = null;

  constructor(params: {
    driverId: string; sessionId: string; resumed: boolean; state: StoredMockSession;
    model: string; effort?: string; permissionMode?: RuntimePermissionMode;
    scripts: readonly MockTurnScript[]; responder?: MockTurnResponder;
    defaultDelayMs: number; defaultContextWindow: number;
  }) {
    this.driverId = params.driverId;
    this.externalSessionId = params.sessionId;
    this.state = params.state;
    this.model = params.model;
    this.scripts = params.scripts;
    this.responder = params.responder;
    this.defaultDelayMs = params.defaultDelayMs;
    this.defaultContextWindow = params.defaultContextWindow;

    this.emitFrame('mock/init', { sessionId: params.sessionId, resumed: params.resumed }, [
      { type: 'session_opened', externalSessionId: params.sessionId, resumed: params.resumed },
      { type: 'config_updated', model: params.model, ...(params.effort ? { effort: params.effort } : {}), mode: params.permissionMode ?? 'auto', agentInitiated: false },
    ]);
  }

  setInteractionHandler(handler: InteractionHandler | null): void { this.interactionHandler = handler; }
  getInteractionHandler(): InteractionHandler | null { return this.interactionHandler; }
  records(): readonly RawRecord[] { return this.retained; }

  subscribeRaw(observer: (record: RawRecord) => void, opts?: RawSubscribeOptions): () => void {
    const afterSeq = opts?.afterSeq;
    const highWater = this.seq;
    this.observers.add(observer);
    if (afterSeq !== undefined) {
      for (const rec of this.retained) {
        if (rec.seq > afterSeq && rec.seq <= highWater) this.safeInvoke(observer, rec);
      }
    }
    return () => { this.observers.delete(observer); };
  }

  async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
    if (this.disposed) return { ok: false, code: 'unreachable', message: 'Session is disposed', requestId: input.inputId };
    if (this.activeTurn) return { ok: false, code: 'busy', message: 'Mock turn is already running', requestId: input.inputId };

    this.emitRequest(input.inputId, { op: 'prompt', inputId: input.inputId, text: input.text });
    const abortController = new AbortController();
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => { resolveDone = resolve; });
    const turn: ActiveMockTurn = { inputId: input.inputId, cancelled: false, abortController, donePromise };
    this.activeTurn = turn;

    if (input.signal) {
      const onSig = () => { void this.abort('stop'); };
      if (input.signal.aborted) onSig();
      else input.signal.addEventListener('abort', onSig, { once: true });
    }

    this.emitFrame('mock/turn_started', { inputId: input.inputId }, [{ type: 'turn_started', inputId: input.inputId }]);
    this.emitResponse(input.inputId, { status: 'accepted' });

    void this.runTurn(turn, input).finally(() => {
      if (this.activeTurn === turn) this.activeTurn = null;
      resolveDone();
      if (!this.disposed && !turn.cancelled && this.pendingQueue.length > 0) setImmediate(() => this.drainQueue());
    });
    return { ok: true, requestId: input.inputId };
  }

  async queue(input: QueueInput): Promise<ControlOutcome> {
    if (this.disposed) return { ok: false, code: 'unreachable', message: 'Session is disposed', requestId: input.inputId };
    this.emitRequest(input.inputId, { op: 'queue', inputId: input.inputId, text: input.text });
    this.pendingQueue.push(input);
    this.emitResponse(input.inputId, { status: 'accepted' });
    if (!this.activeTurn) setImmediate(() => this.drainQueue());
    return { ok: true, requestId: input.inputId };
  }

  async withdraw(inputId: string): Promise<ControlOutcome> {
    this.emitRequest(inputId, { op: 'withdraw', inputId });
    const idx = this.pendingQueue.findIndex((item) => item.inputId === inputId);
    if (idx === -1) {
      this.emitResponse(inputId, { status: 'rejected', code: 'not_queued', message: `Input "${inputId}" is not queued` });
      return { ok: false, code: 'not_queued', message: `Input "${inputId}" is not queued`, requestId: inputId };
    }
    this.pendingQueue.splice(idx, 1);
    this.emitResponse(inputId, { status: 'accepted' });
    return { ok: true, requestId: inputId };
  }

  async abort(reason: CancelReason = 'stop'): Promise<ControlOutcome> {
    const requestId = randomUUID();
    this.emitRequest(requestId, { op: 'abort', reason });
    const turn = this.activeTurn;
    if (!turn) {
      this.emitResponse(requestId, { status: 'accepted', data: { noActiveTurn: true } });
      return { ok: true, code: 'no_active_turn', message: 'No active turn to abort', requestId };
    }
    turn.cancelled = true;
    turn.abortController.abort(reason);
    await turn.donePromise;
    this.emitResponse(requestId, { status: 'accepted' });
    return { ok: true, requestId };
  }

  async setPermissionMode(mode: RuntimePermissionMode): Promise<ControlOutcome> {
    const requestId = randomUUID();
    this.emitRequest(requestId, { op: 'set_permission_mode', mode });
    this.emitFrame('mock/config', { mode }, [{ type: 'config_updated', mode, agentInitiated: false }]);
    this.emitResponse(requestId, { status: 'accepted' });
    return { ok: true, requestId };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingQueue.length = 0;
    if (this.activeTurn) {
      this.activeTurn.cancelled = true;
      this.activeTurn.abortController.abort('close');
      await this.activeTurn.donePromise;
    }
    this.emitResponse('dispose', { status: 'exited', exitCode: 0, signal: null });
    this.observers.clear();
  }

  private async runTurn(turn: ActiveMockTurn, input: ResolvedPromptInput): Promise<void> {
    const turnIndex = this.state.turnCount++;
    this.state.history.push(input.text);
    const script: MockTurnScript = this.responder
      ? await this.responder({ sessionId: this.externalSessionId, turnIndex, prompt: input.text, model: this.model, history: [...this.state.history] })
      : this.scripts[turnIndex] ?? { text: `[mock] ${input.text}` };

    const emitCancel = () => this.emitFrame('mock/turn_ended', { cancelled: true }, [{ type: 'turn_ended', outcome: 'cancelled' }]);
    if (!(await sleepAbortable(script.delayMs ?? this.defaultDelayMs, turn.abortController.signal)) || turn.cancelled) { emitCancel(); return; }
    if (script.thinking) this.emitFrame('mock/thinking', { thinking: script.thinking }, [{ type: 'thinking_delta', text: script.thinking }]);

    for (let i = 0; i < (script.toolCalls?.length ?? 0); i += 1) {
      if (turn.cancelled) { emitCancel(); return; }
      const tc = script.toolCalls![i];
      const callId = tc.callId ?? `mock-call-${turnIndex + 1}-${i + 1}`;
      this.emitFrame('mock/tool_start', tc, [{
        type: 'tool_started', callId, toolName: tc.toolName,
        ...(tc.writing !== undefined ? { writing: tc.writing } : {}),
        ...(tc.input !== undefined ? { input: { raw: tc.input } } : {}),
      }]);
      if (!(await sleepAbortable(tc.delayMs ?? 0, turn.abortController.signal)) || turn.cancelled) { emitCancel(); return; }
      this.emitFrame('mock/tool_end', tc, [{
        type: 'tool_ended', callId, toolName: tc.toolName,
        output: { raw: tc.output ?? 'ok', ...(typeof tc.output === 'string' ? { stdout: tc.output } : {}), isError: Boolean(tc.isError) },
      }]);
    }

    if (script.error !== undefined) {
      const failure = classifyFailure(script.error);
      this.emitFrame('mock/error', { error: script.error }, [
        { type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure },
      ]);
      return;
    }

    const chunks = script.chunks ?? (script.text !== undefined ? [script.text] : [`[mock] ${input.text}`]);
    for (const chunk of chunks) {
      if (turn.cancelled) { emitCancel(); return; }
      if (chunk) this.emitFrame('mock/text', { text: chunk }, [{ type: 'text_delta', text: chunk }]);
    }

    const finalText = chunks.join('');
    const inputTokens = script.usage?.inputTokens ?? Math.max(8, estimateTokens(input.text));
    const outputTokens = script.usage?.outputTokens ?? Math.max(4, estimateTokens(finalText));
    const cacheReadTokens = script.usage?.cacheReadTokens ?? (turnIndex > 0 ? 64 : 0);
    const cacheWriteTokens = script.usage?.cacheWriteTokens ?? (turnIndex === 0 ? 64 : 0);
    const thinkingTokens = script.usage?.thinkingTokens ?? (script.thinking ? estimateTokens(script.thinking) : 0);
    const contextTokens = script.usage?.contextTokens ?? (inputTokens + cacheReadTokens + cacheWriteTokens);
    const usage: UsageSnapshot = {
      inputTokens, outputTokens, thinkingTokens, cacheReadTokens, cacheWriteTokens,
      totalTokens: script.usage?.totalTokens ?? (inputTokens + outputTokens + thinkingTokens + cacheReadTokens + cacheWriteTokens),
      contextTokens, costCents: script.usage?.costCents ?? 0,
    };
    this.emitFrame('mock/usage', usage, [
      { type: 'usage_updated', usage, usageKind: 'turn_total', contextTokens, contextWindow: script.contextWindow ?? this.defaultContextWindow },
    ]);
    this.emitFrame('mock/turn_ended', { finalText }, [{ type: 'turn_ended', outcome: 'completed', finalText }]);
  }

  private drainQueue(): void {
    if (this.disposed || this.activeTurn || this.pendingQueue.length === 0) return;
    void this.prompt(this.pendingQueue.shift()!);
  }

  private emitFrame(frameType: string, native: unknown, events: readonly RuntimeEventBody[]): void {
    this.emitRecord({ kind: 'frame', sessionId: this.externalSessionId, agentPath: [], seq: ++this.seq, receivedAt: Date.now(), frameType, native, events });
  }
  private emitRequest(id: string, body: ControlRequestBody): void {
    this.emitRecord({ kind: 'request', sessionId: this.externalSessionId, agentPath: [], seq: ++this.seq, receivedAt: Date.now(), id, direction: 'toRuntime', body });
  }
  private emitResponse(requestId: string, body: ControlResponseBody): void {
    this.emitRecord({ kind: 'response', sessionId: this.externalSessionId, agentPath: [], seq: ++this.seq, receivedAt: Date.now(), requestId, body });
  }
  private emitRecord(record: RawRecord): void {
    this.retained.push(record);
    for (const obs of [...this.observers]) this.safeInvoke(obs, record);
  }
  private safeInvoke(fn: (rec: RawRecord) => void, rec: RawRecord): void {
    try { fn(rec); } catch { /* isolate observer failures */ }
  }
}

export class MockHarnessDriver implements HarnessDriver {
  readonly id: string;
  readonly transport = 'in-process' as const;
  readonly continuationKey = 'mock';

  private readonly scripts: readonly MockTurnScript[];
  private readonly responder?: MockTurnResponder;
  private readonly defaultDelayMs: number;
  private readonly defaultContextWindow: number;
  private readonly sessions = new Map<string, StoredMockSession>();
  private sessionSeq = 0;

  constructor(opts: MockHarnessDriverOptions = {}) {
    this.id = opts.id ?? 'mock';
    this.scripts = opts.scripts ? [...opts.scripts] : [];
    this.responder = opts.responder;
    this.defaultDelayMs = Math.max(0, opts.defaultDelayMs ?? 0);
    this.defaultContextWindow = opts.defaultContextWindow ?? 128_000;
  }

  matchesModel(model: string): boolean {
    const lower = model.trim().toLowerCase();
    return lower === 'mock' || lower.startsWith('mock/');
  }

  normalizeModel(model: string): string {
    const t = model.trim();
    if (t.toLowerCase().startsWith('mock/')) return t.slice(5).trim() || t;
    return t;
  }

  async probe(): Promise<DriverInstallation> {
    return { driverId: this.id, transport: this.transport, available: true, version: '1.0.0-mock' };
  }

  capabilities(_installation: DriverInstallation): HarnessCapabilities { return MOCK_DRIVER_CAPABILITIES; }

  async open(options: HarnessOpenOptions): Promise<HarnessSessionSpi> {
    assertSupportedOpenOptions(this.id, MOCK_DRIVER_CAPABILITIES, options);
    const requestedId = options.sessionId?.trim();
    const existing = requestedId ? this.sessions.get(requestedId) : undefined;
    let sessionId: string;
    let state: StoredMockSession;
    let resumed = false;

    if (options.fork && existing) {
      sessionId = `mock-fork-${++this.sessionSeq}`;
      state = { turnCount: existing.turnCount, history: [...existing.history] };
      this.sessions.set(sessionId, state);
      resumed = true;
    } else if (existing && requestedId) {
      sessionId = requestedId; state = existing; resumed = true;
    } else {
      sessionId = requestedId || `mock-sess-${++this.sessionSeq}`;
      state = { turnCount: 0, history: [] };
      this.sessions.set(sessionId, state);
    }

    return new MockHarnessSessionSpi({
      driverId: this.id, sessionId, resumed, state,
      model: options.model?.trim() || 'mock/default',
      effort: options.effort, permissionMode: options.permissionMode,
      scripts: this.scripts, responder: this.responder,
      defaultDelayMs: this.defaultDelayMs, defaultContextWindow: this.defaultContextWindow,
    });
  }
}

import type {
  DriverInstallation,
  HarnessCapabilities,
  HarnessDriver,
  HarnessOpenOptions,
  HarnessSessionSpi,
  RawRecord,
  UsageKind,
} from '@leaf/harness';
import type { PersistentCliSessionHandle, PiAiRuntime } from '../../src/index.ts';

export function makeMockHandle(opts: {
  sessionId?: string;
  worktreeRoot?: string;
  driverId?: string;
  continuationKey?: string;
  runtimeId?: string | null;
  model?: string | null;
  effort?: string | null;
  sandboxMode?: string | null;
  permissionMode?: string | null;
  compactBoundary?: string | null;
  compactSeq?: number | null;
  pid?: number;
  session?: unknown;
} = {}) {
  let exited = false;
  const abortedTurns: string[] = [];
  const stoppedTasks: string[] = [];
  let closeCalls = 0;

  const handle: PersistentCliSessionHandle = {
    driverId: opts.driverId ?? 'claude',
    continuationKey: opts.continuationKey ?? 'claude',
    runtimeId: opts.runtimeId !== undefined ? opts.runtimeId : 'rt-1',
    worktreeRoot: opts.worktreeRoot ?? '/tmp/wt-worker-1',
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    ...(opts.effort !== undefined ? { effort: opts.effort } : {}),
    ...(opts.sandboxMode !== undefined ? { sandboxMode: opts.sandboxMode } : {}),
    ...(opts.permissionMode !== undefined ? { permissionMode: opts.permissionMode } : {}),
    ...(opts.compactBoundary !== undefined ? { compactBoundary: opts.compactBoundary } : {}),
    ...(opts.compactSeq !== undefined ? { compactSeq: opts.compactSeq } : {}),
    ...(opts.session !== undefined ? { session: opts.session } : {}),
    pid: opts.pid ?? 42001,
    externalSessionId: opts.sessionId ?? 'sess-abc-1',
    isExited: () => exited,
    getActiveBackgroundTasks: () => 0,
    abortTurn: (reason = 'stop') => {
      abortedTurns.push(reason);
    },
    stopTask: (taskId: string) => {
      stoppedTasks.push(taskId);
      return true;
    },
    closeProcess: () => {
      closeCalls += 1;
      exited = true;
    },
  };

  return {
    handle,
    get exited() {
      return exited;
    },
    get abortedTurns() {
      return abortedTurns;
    },
    get stoppedTasks() {
      return stoppedTasks;
    },
    get closeCalls() {
      return closeCalls;
    },
    getCloseCalls: () => closeCalls,
  };
}

export function createPersistentStubDriver(opts: {
  id: string;
  continuationKey: string;
  supportsNativeSandbox?: boolean;
  supportsPersistentSession?: boolean;
  eventsLog?: string[];
  awaitPrompt?: boolean;
  steer?: HarnessSessionSpi['steer'];
  onPrompt: (ctx: {
    turnIndex: number;
    openIndex: number;
    inputId: string;
    promptText: string;
    openOpts: HarnessOpenOptions;
    emit: (rec: RawRecord) => void;
    abortSignal?: AbortSignal;
  }) =>
    | Promise<{ ok: boolean; code?: string; message?: string } | void>
    | { ok: boolean; code?: string; message?: string }
    | void;
  onDispose?: (openIndex: number) => Promise<void> | void;
}) {
  let openCount = 0;
  let disposeCount = 0;
  let abortCount = 0;
  let promptCount = 0;
  const openCalls: HarnessOpenOptions[] = [];

  const driver: HarnessDriver = {
    id: opts.id,
    transport: 'in-process',
    continuationKey: opts.continuationKey,
    capabilities: () => ({
      transport: 'in-process',
      supportsResume: true,
      supportsFork: false,
      supportsSteer: 'none',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      supportsNativeSandbox: opts.supportsNativeSandbox ?? true,
      ...(opts.supportsPersistentSession ? { supportsPersistentSession: true } : {}),
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
    }),
    probe: async () => ({ driverId: opts.id, transport: 'in-process', available: true }),
    open: async (openOpts) => {
      openCount += 1;
      const myOpenIndex = openCount;
      opts.eventsLog?.push(`open:${myOpenIndex}:${openOpts.sessionId ?? 'fresh'}`);
      openCalls.push(openOpts);
      const observers = new Set<(rec: RawRecord) => void>();
      const records: RawRecord[] = [];
      let seq = 0;
      let disposed = false;
      let extSid: string | null = openOpts.sessionId ?? null;
      let cancelActiveTurn: (() => void) | null = null;

      const emit = (rec: RawRecord) => {
        if (rec.kind === 'frame') {
          for (const ev of rec.events) {
            if (ev.type === 'session_opened') extSid = ev.externalSessionId;
          }
        }
        records.push(rec);
        for (const fn of [...observers]) fn(rec);
      };

      const spi: HarnessSessionSpi = {
        driverId: opts.id,
        steer: opts.steer,
        get externalSessionId() {
          return extSid;
        },
        capabilities: driver.capabilities({ driverId: opts.id, transport: 'in-process', available: true }),
        setInteractionHandler: () => {},
        subscribeRaw: (fn) => {
          observers.add(fn);
          return () => observers.delete(fn);
        },
        records: () => records,
        prompt: async (input) => {
          if (disposed) {
            return {
              ok: false,
              code: opts.awaitPrompt ? 'unreachable' : 'closed',
              message: 'session disposed',
              requestId: input.inputId,
            };
          }
          promptCount += 1;
          const myTurn = promptCount;
          const ac = new AbortController();
          cancelActiveTurn = () => {
            ac.abort('stop');
            seq += 1;
            emit({
              kind: 'frame',
              sessionId: extSid ?? 's-local',
              agentPath: [],
              seq,
              receivedAt: Date.now(),
              frameType: `${opts.continuationKey}/turn_cancelled`,
              native: { type: 'turn_cancelled' },
              events: [{ type: 'turn_ended', outcome: 'cancelled' }],
            });
          };
          const ctx = {
            turnIndex: myTurn,
            openIndex: myOpenIndex,
            inputId: input.inputId,
            promptText: input.text,
            openOpts,
            emit: (rec: RawRecord) => {
              seq = Math.max(seq + 1, rec.seq);
              emit({ ...rec, seq });
            },
            abortSignal: ac.signal,
          };
          if (opts.awaitPrompt) {
            const custom = await opts.onPrompt(ctx);
            if (custom && !custom.ok) {
              return {
                ok: false,
                code: (custom.code ?? 'busy') as 'busy',
                message: custom.message ?? 'rejected',
                requestId: input.inputId,
              };
            }
          } else {
            void Promise.resolve(opts.onPrompt(ctx));
          }
          return { ok: true, requestId: input.inputId };
        },
        queue: async (input) => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }),
        abort: async () => {
          abortCount += 1;
          cancelActiveTurn?.();
          cancelActiveTurn = null;
          return { ok: true, requestId: 'abort' };
        },
        dispose: async () => {
          if (disposed) return;
          disposed = true;
          disposeCount += 1;
          opts.eventsLog?.push(`dispose-start:${myOpenIndex}`);
          if (opts.onDispose) await opts.onDispose(myOpenIndex);
          opts.eventsLog?.push(`dispose-end:${myOpenIndex}`);
          seq += 1;
          emit({
            kind: 'response',
            sessionId: extSid ?? 's-local',
            agentPath: [],
            seq,
            receivedAt: Date.now(),
            requestId: 'dispose',
            body: { status: 'exited', exitCode: 0, signal: null },
          });
          observers.clear();
        },
      };
      return spi;
    },
  };

  return {
    driver,
    get openCount() {
      return openCount;
    },
    get disposeCount() {
      return disposeCount;
    },
    get abortCount() {
      return abortCount;
    },
    get promptCount() {
      return promptCount;
    },
    openCalls,
  };
}

export function makeStubSpi(opts: {
  driverId: string;
  externalSessionId?: string | null;
  supportsSteer?: HarnessCapabilities['supportsSteer'];
  supportsNativeSandbox?: boolean;
  onPrompt?: (args: {
    inputId: string;
    text: string;
    sessionId: string;
    emit: (rec: RawRecord) => void;
    nextSeq: () => number;
  }) =>
    | Promise<{ ok: boolean; code?: string; message?: string }>
    | { ok: boolean; code?: string; message?: string };
  onDeliver?: (args: {
    inputId: string;
    text: string;
    emit: (rec: RawRecord) => void;
    nextSeq: () => number;
  }) => Promise<{
    ok: boolean;
    landed: 'started' | 'queued' | 'steered' | 'rejected';
    code?: string;
    message?: string;
  }>;
}) {
  const observers = new Set<(rec: RawRecord) => void>();
  let seq = 0;
  let promptCalls = 0;
  let deliverCalls = 0;
  let disposed = false;
  const nextSeq = () => ++seq;
  const emit = (rec: RawRecord) => {
    for (const fn of [...observers]) fn(rec);
  };
  const sessionId = opts.externalSessionId ?? 'sess-stub-1';
  const spi: HarnessSessionSpi = {
    records: () => [],
    driverId: opts.driverId,
    get externalSessionId() {
      return sessionId;
    },
    capabilities: {
      transport: 'in-process',
      supportsResume: true,
      supportsFork: false,
      supportsSteer: opts.supportsSteer ?? 'cancel_resend',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      supportsNativeSandbox: opts.supportsNativeSandbox ?? true,
      supportsPersistentSession: true,
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
    },
    setInteractionHandler: () => {},
    subscribeRaw: (fn) => {
      observers.add(fn);
      return () => {
        observers.delete(fn);
      };
    },
    prompt: async (input) => {
      promptCalls += 1;
      if (opts.onPrompt) {
        const res = await opts.onPrompt({ inputId: input.inputId, text: input.text, sessionId, emit, nextSeq });
        return {
          ok: res.ok,
          ...(res.code ? { code: res.code } : {}),
          ...(res.message ? { message: res.message } : {}),
          requestId: input.inputId || `req-${promptCalls}`,
        } as Awaited<ReturnType<HarnessSessionSpi['prompt']>>;
      }
      return { ok: true, requestId: input.inputId || `req-${promptCalls}` };
    },
    queue: async (input) => {
      deliverCalls += 1;
      if (opts.onDeliver) {
        const res = await opts.onDeliver({ inputId: input.inputId, text: input.text, emit, nextSeq });
        return {
          ok: res.ok,
          ...(res.code ? { code: res.code } : {}),
          ...(res.message ? { message: res.message } : {}),
          requestId: `req-q-${deliverCalls}`,
        } as Awaited<ReturnType<HarnessSessionSpi['queue']>>;
      }
      return { ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId };
    },
    withdraw: async (id) => ({ ok: false, code: 'not_queued', message: 'not_queued', requestId: id }),
    abort: async () => ({ ok: true, requestId: 'req-abort' }),
    stopTask: async () => ({ ok: true, requestId: 'req-stop-task' }),
    dispose: async () => {
      disposed = true;
    },
  };
  return {
    spi,
    emit,
    nextSeq,
    getPromptCalls: () => promptCalls,
    getDeliverCalls: () => deliverCalls,
    isDisposed: () => disposed,
  };
}

export function makeStubDriver(
  id: string,
  openFn: HarnessDriver['open'],
  opts: { supportsSteer?: HarnessCapabilities['supportsSteer']; supportsNativeSandbox?: boolean } = {},
): HarnessDriver {
  return {
    id,
    transport: 'in-process',
    continuationKey: id,
    probe: async () => ({ driverId: id, transport: 'in-process', available: true }),
    capabilities: () => ({
      transport: 'in-process',
      supportsPersistentSession: true,
      supportsResume: true,
      supportsFork: false,
      supportsSteer: opts.supportsSteer ?? 'cancel_resend',
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      ...(opts.supportsNativeSandbox !== undefined ? { supportsNativeSandbox: opts.supportsNativeSandbox } : {}),
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
    }),
    open: openFn,
  };
}

export function createSequenceDriver(opts: {
  id: string;
  continuationKey: string;
  modelPrefix: string;
  supportsNativeSandbox?: boolean;
  turns: Array<{
    sessionId?: string;
    usage: {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      totalTokens?: number;
      contextTokens?: number;
      costCents?: number;
      usageKind?: UsageKind;
    };
    text?: string;
  }>;
  onOpen?: (openOpts: HarnessOpenOptions, prompt: string) => void;
}): HarnessDriver {
  let seqCounter = 0;
  let sessionCounter = 0;
  let turnIdx = 0;
  const caps: HarnessCapabilities = {
    transport: 'in-process',
    supportsResume: true,
    supportsFork: false,
    supportsSteer: 'cancel_resend',
    supportsInteractiveApprovals: false,
    supportsUserQuestions: false,
    supportsArtifacts: false,
    supportsLiveModelSwitch: false,
    supportsLiveEffortSwitch: false,
    supportsLivePermissionSwitch: false,
    supportsNativeSandbox: opts.supportsNativeSandbox ?? true,
    attribution: 'none',
    queue: { durable: false },
    refusedOptions: {},
  };
  return {
    id: opts.id,
    transport: 'in-process',
    continuationKey: opts.continuationKey,
    matchesModel: (model) => model.trim().toLowerCase().startsWith(`${opts.modelPrefix}/`),
    normalizeModel: (model) => model.trim().slice(opts.modelPrefix.length + 1),
    probe: async (): Promise<DriverInstallation> => ({ driverId: opts.id, transport: 'in-process', available: true }),
    capabilities: () => caps,
    open: async (openOpts): Promise<HarnessSessionSpi> => {
      const turnSpecOnOpen = opts.turns[Math.min(turnIdx, opts.turns.length - 1)]!;
      const sid = openOpts.sessionId ?? turnSpecOnOpen.sessionId ?? `${opts.continuationKey}-sess-${++sessionCounter}`;
      const retained: RawRecord[] = [];
      const observers = new Set<(rec: RawRecord) => void>();
      const emit = (rec: RawRecord) => {
        retained.push(rec);
        for (const fn of [...observers]) fn(rec);
      };
      return {
        driverId: opts.id,
        externalSessionId: sid,
        capabilities: caps,
        setInteractionHandler: () => {},
        records: () => retained,
        subscribeRaw: (obs) => {
          observers.add(obs);
          return () => observers.delete(obs);
        },
        prompt: async (input) => {
          opts.onOpen?.(openOpts, input.text);
          const turnSpec = opts.turns[Math.min(turnIdx++, opts.turns.length - 1)]!;
          emit({
            kind: 'frame',
            sessionId: sid,
            agentPath: [],
            seq: ++seqCounter,
            receivedAt: Date.now(),
            frameType: `${opts.continuationKey}/started`,
            native: { thread_id: sid },
            events: [{ type: 'session_opened', externalSessionId: sid, resumed: Boolean(openOpts.sessionId) }],
          });
          emit({
            kind: 'frame',
            sessionId: sid,
            agentPath: [],
            seq: ++seqCounter,
            receivedAt: Date.now(),
            frameType: `${opts.continuationKey}/turn.completed`,
            native: { usage: turnSpec.usage },
            events: [
              {
                type: 'usage_updated',
                usage: turnSpec.usage,
                ...(turnSpec.usage.usageKind ? { usageKind: turnSpec.usage.usageKind } : {}),
                ...(turnSpec.usage.contextTokens !== undefined ? { contextTokens: turnSpec.usage.contextTokens } : {}),
              },
              { type: 'turn_ended', outcome: 'completed', finalText: turnSpec.text ?? `${opts.id}:ok` },
            ],
          });
          return { ok: true, requestId: input.inputId };
        },
        queue: async (input) => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }),
        withdraw: async (inputId) => ({ ok: false, code: 'not_queued', message: 'not queued', requestId: inputId }),
        abort: async () => ({ ok: true, requestId: 'abort' }),
        setPermissionMode: async () => ({ ok: true, requestId: 'perm' }),
        dispose: async () => {
          observers.clear();
        },
      };
    },
  };
}

export function createSpyCodexDriver(opts: {
  id?: string;
  asyncEmit?: boolean;
  finalText?: string;
} = {}): {
  driver: HarnessDriver;
  openCalls: HarnessOpenOptions[];
  disposedCount: () => number;
} {
  const id = opts.id ?? 'oar-codex';
  const openCalls: HarnessOpenOptions[] = [];
  let seq = 0;
  let openSeq = 0;
  let disposed = 0;
  const driver: HarnessDriver = {
    id,
    continuationKey: 'codex',
    transport: 'in-process',
    probe: async () => ({ driverId: id, transport: 'in-process', available: true }),
    capabilities: () => ({
      transport: 'in-process',
      supportsResume: true,
      supportsPersistentSession: true,
      supportsSteer: 'none',
      supportsFork: false,
      supportsInteractiveApprovals: false,
      supportsUserQuestions: false,
      supportsArtifacts: false,
      supportsNativeSandbox: true,
      attribution: 'none',
      queue: { durable: false },
      refusedOptions: {},
    }),
    open: async (openOpts: HarnessOpenOptions) => {
      openCalls.push(openOpts);
      const sid = openOpts.sessionId ?? `codex-sid-${++openSeq}`;
      const observers = new Set<(rec: RawRecord) => void>();
      const emit = (rec: RawRecord) => {
        for (const fn of [...observers]) fn(rec);
      };
      return {
        driverId: id,
        externalSessionId: sid,
        pid: 42000 + openSeq,
        capabilities: driver.capabilities({ driverId: id, transport: 'in-process', available: true }),
        subscribeRaw: (obs) => {
          observers.add(obs);
          return () => {
            observers.delete(obs);
          };
        },
        setTurnEnv() {},
        setInteractionHandler() {},
        records: () => [],
        prompt: async (input) => {
          const send = () => {
            emit({
              kind: 'frame',
              native: {},
              sessionId: sid,
              agentPath: [],
              seq: ++seq,
              receivedAt: Date.now(),
              frameType: 'codex/turn.started',
              events: [{ type: 'turn_started', inputId: input.inputId }],
            });
            emit({
              kind: 'frame',
              native: {},
              sessionId: sid,
              agentPath: [],
              seq: ++seq,
              receivedAt: Date.now(),
              frameType: 'codex/turn.completed',
              events: [{ type: 'turn_ended', outcome: 'completed', finalText: opts.finalText ?? 'codex-ok' }],
            });
          };
          if (opts.asyncEmit) setImmediate(send);
          else send();
          return { ok: true, requestId: input.inputId };
        },
        queue: async (input) => ({ ok: false, code: 'unsupported', message: 'unsupported', requestId: input.inputId }),
        withdraw: async (inputId) => ({ ok: false, code: 'not_queued', message: 'not queued', requestId: inputId }),
        abort: async () => ({ ok: true, requestId: 'abort' }),
        setPermissionMode: async () => ({ ok: true, requestId: 'perm' }),
        dispose: async () => {
          disposed += 1;
          observers.clear();
        },
      };
    },
  };
  return { driver, openCalls, disposedCount: () => disposed };
}

export interface CapturedPiCall {
  api: string;
  model: Record<string, unknown>;
  options: Record<string, unknown>;
}

export function createFakePiAiRuntime(replyText = 'ok'): { runtime: PiAiRuntime; calls: CapturedPiCall[] } {
  const calls: CapturedPiCall[] = [];
  const runtime: PiAiRuntime = {
    normalizeContext: (ctx) => ctx,
    loadApi: async (api) => ({
      stream: (model, _ctx, opts = {}) => {
        calls.push({ api, model, options: opts });
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text_delta', delta: replyText };
          },
          async result() {
            return {
              content: [{ type: 'text', text: replyText }],
              usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0 },
              stopReason: 'stop',
            };
          },
        };
      },
    }),
  };
  return { runtime, calls };
}

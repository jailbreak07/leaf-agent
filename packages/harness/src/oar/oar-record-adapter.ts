// Adapts an upstream `@botiverse/oar` Session onto `@leaf/harness` HarnessSessionSpi.
// Uses a lightweight open-time buffer (released on first subscription) rather than duplicating
// HarnessSessionKernel's retained record ring. Zero top-level await.

import { randomUUID } from 'node:crypto';
import { capWireValue } from '../drivers/agy-stream-json.ts';
import type { HarnessCapabilities } from '../contracts/driver.ts';
import { classifyFailure, redactSecrets } from '../contracts/failure.ts';
import type {
  ControlRequestBody,
  FrameRecord,
  RawRecord,
  RequestRecord,
  ResponseRecord,
  RuntimeEventBody,
} from '../contracts/records.ts';
import type {
  CancelReason,
  ControlOutcome,
  HarnessSessionSpi,
  InteractionHandler,
  QueueInput,
  RawSubscribeOptions,
  ResolvedPromptInput,
  SteerInput,
} from '../contracts/session.ts';
import { trackCodexEnvelopeTurn, type EnvelopeLaunchMeta } from './envelope-launcher.ts';
import {
  asObj,
  createOarEventMapper,
  createSecretScrubber,
  mapOarControlOutcome,
  mapOarRequestBody,
  type ExternalOarControlResult,
  type SecretScrubber,
} from './oar-event-mapper.ts';

export { createSecretScrubber, type ExternalOarControlResult, type SecretScrubber };

export interface ExternalOarSession {
  nativeSessionFile?(): Promise<string | null>;
  readonly id: string;
  prompt(input: string, opts?: Record<string, unknown>): Promise<ExternalOarControlResult>;
  steer?(input: string, opts?: Record<string, unknown>): Promise<ExternalOarControlResult>;
  queue(input: string, opts?: Record<string, unknown>): Promise<ExternalOarControlResult>;
  withdraw?(inputId: string): Promise<ExternalOarControlResult>;
  abort(): Promise<ExternalOarControlResult>;
  stopTask?(taskId: string): Promise<ExternalOarControlResult>;
  rawEvents(
    observer: (record: Record<string, unknown>) => void,
    cursor?: { readonly sessionId: string; readonly afterSeq: number },
  ): () => void;
  dispose(): Promise<void>;
}

export const DEFAULT_EXTERNAL_OAR_DISPOSE_TIMEOUT_MS = 5_000;
const MAX_OPEN_TIME_BUFFER_RECORDS = 512;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Lightweight open-time record buffer: buffers only startup records emitted before the
 * first `subscribeRaw` attaches (typically `HarnessSessionKernel`'s synchronous constructor),
 * then drains and streams live directly with zero duplicate ring-buffer retention.
 */
class OpenTimeRecordStream {
  private startupBuffer: RawRecord[] = [];
  private hasSubscribed = false;
  private readonly observers = new Set<(rec: RawRecord) => void>();
  private seq = 0;

  private push(record: RawRecord): RawRecord {
    if (!this.hasSubscribed) {
      if (this.startupBuffer.length >= MAX_OPEN_TIME_BUFFER_RECORDS) {
        this.startupBuffer.shift();
      }
      this.startupBuffer.push(record);
    }
    for (const obs of this.observers) {
      try {
        obs(record);
      } catch {
        // Observer isolation
      }
    }
    return record;
  }

  emitFrame(params: {
    readonly sessionId: string;
    readonly agentPath: readonly string[];
    readonly spanId?: string;
    readonly receivedAt: number;
    readonly frameType: string;
    readonly native: unknown;
    readonly events: readonly RuntimeEventBody[];
  }): FrameRecord {
    this.seq += 1;
    return this.push({
      kind: 'frame',
      sessionId: params.sessionId,
      agentPath: params.agentPath,
      ...(params.spanId !== undefined ? { spanId: params.spanId } : {}),
      seq: this.seq,
      receivedAt: params.receivedAt,
      frameType: params.frameType,
      native: params.native,
      events: params.events,
    }) as FrameRecord;
  }

  emitRequest(params: {
    readonly sessionId: string;
    readonly agentPath: readonly string[];
    readonly spanId?: string;
    readonly receivedAt: number;
    readonly id: string;
    readonly direction: 'toRuntime' | 'toApp';
    readonly body: ControlRequestBody;
  }): RequestRecord {
    this.seq += 1;
    return this.push({
      kind: 'request',
      sessionId: params.sessionId,
      agentPath: params.agentPath,
      ...(params.spanId !== undefined ? { spanId: params.spanId } : {}),
      seq: this.seq,
      receivedAt: params.receivedAt,
      id: params.id,
      direction: params.direction,
      body: params.body,
    }) as RequestRecord;
  }

  emitResponse(params: {
    readonly sessionId: string;
    readonly agentPath: readonly string[];
    readonly spanId?: string;
    readonly receivedAt: number;
    readonly requestId: string;
    readonly body: ResponseRecord['body'];
  }): ResponseRecord {
    this.seq += 1;
    return this.push({
      kind: 'response',
      sessionId: params.sessionId,
      agentPath: params.agentPath,
      ...(params.spanId !== undefined ? { spanId: params.spanId } : {}),
      seq: this.seq,
      receivedAt: params.receivedAt,
      requestId: params.requestId,
      body: params.body,
    }) as ResponseRecord;
  }

  subscribeRaw(observer: (record: RawRecord) => void, opts?: RawSubscribeOptions): () => void {
    const buffered = this.startupBuffer;
    if (!this.hasSubscribed) {
      this.hasSubscribed = true;
      this.startupBuffer = [];
    }
    const afterSeq = opts?.afterSeq;
    if (afterSeq !== undefined && buffered.length > 0) {
      for (const rec of buffered) {
        if (rec.seq > afterSeq) {
          try {
            observer(rec);
          } catch {
            // Observer isolation
          }
        }
      }
    }
    this.observers.add(observer);
    return () => {
      this.observers.delete(observer);
    };
  }

  records(): readonly RawRecord[] {
    return this.startupBuffer;
  }

  clear(): void {
    this.startupBuffer = [];
    this.observers.clear();
  }
}

export interface AdaptExternalOarSessionOptions {
  readonly readTranscript?: HarnessSessionSpi["readTranscript"];
  readonly resumed?: boolean;
  readonly onDispose?: () => Promise<void> | void;
  readonly requestLauncherEof?: () => void;
  readonly onDisposeTimeout?: () => Promise<void> | void;
  readonly scrubber?: SecretScrubber;
  readonly disposeTimeoutMs?: number;
  readonly trackCodexProcesses?: boolean;
  readonly readMeta?: () => EnvelopeLaunchMeta | null;
  readonly onChildSpawn?: (info: { readonly pid: number | null; readonly args: readonly string[] }) => void;
  readonly fallbackContextWindow?: number;
}

/** Wraps an upstream `@botiverse/oar` Session as a `@leaf/harness` HarnessSessionSpi. */
export function adaptExternalOarSession(
  driverId: string,
  capabilities: HarnessCapabilities,
  oarSession: ExternalOarSession,
  opts?: AdaptExternalOarSessionOptions,
): HarnessSessionSpi {
  const rootSessionId = oarSession.id;
  const scrubber = opts?.scrubber;
  // Pi's RPC transport accepts the same native image attachments as the other
  // OAR runtimes. Keep this capability at the adapter boundary so the image
  // path is preserved all the way to the upstream session instead of being
  // silently reduced to text-only input.
  const supportsNativeImages =
    driverId === 'oar-claude' ||
    driverId === 'oar-codex' ||
    driverId === 'oar-agy' ||
    driverId === 'oar-pi';
  const inputOptions = (input: ResolvedPromptInput, includeImages = true) => {
    const images = includeImages && supportsNativeImages
      ? input.artifacts?.flatMap(a => a.kind === 'image' && a.path ? [{ path: a.path, mediaType: a.mimeType }] : [])
      : undefined;
    return { inputId: toOarInputId(input.inputId), ...(images?.length ? { images } : {}) };
  };
  const sendWithImageFallback = async (
    call: (opts: ReturnType<typeof inputOptions>) => Promise<ExternalOarControlResult> | ExternalOarControlResult,
    input: ResolvedPromptInput,
  ): Promise<ControlOutcome> => {
    const optsWithImages = inputOptions(input, true);
    let res = await call(optsWithImages);
    const body = res.response?.body;
    if (
      driverId === 'oar-agy' &&
      optsWithImages.images?.length &&
      body?.kind === 'rejected' &&
      body.code === 'unsupported' &&
      typeof body.reason === 'string' &&
      /takes no image input|does not support image/i.test(body.reason)
    ) {
      res = await call(inputOptions(input, false));
    }
    return mapOarControlOutcome(res, scrubber);
  };
  let interactionHandler: InteractionHandler | null = null;
  const stream = new OpenTimeRecordStream();
  const activeBgTasks = new Map<string, { background: boolean; ambient: boolean }>();
  const leafToOarInputId = new Map<string, string>();
  const oarToLeafInputId = new Map<string, string>();

  const toOarInputId = (leafId: string): string => {
    if (UUID_RE.test(leafId)) return leafId;
    const existing = leafToOarInputId.get(leafId);
    if (existing) return existing;
    const mapped = randomUUID();
    leafToOarInputId.set(leafId, mapped);
    oarToLeafInputId.set(mapped, leafId);
    return mapped;
  };
  const fromOarInputId = (oarId: string | undefined): string | undefined =>
    oarId ? (oarToLeafInputId.get(oarId) ?? oarId) : undefined;

  const mapper = createOarEventMapper({
    scrubber,
    fromOarInputId,
    resumed: Boolean(opts?.resumed),
    fallbackContextWindow: opts?.fallbackContextWindow,
  });
  const scrub = <T>(val: T): T => (scrubber ? scrubber.redact(val) : val);
  const scrubText = (s: string): string => (scrubber ? scrubber.redactText(s) : redactSecrets(s));

  let cachedPid: number | null = null;
  let spawnNotified = false;
  let rootExitedEmitted = false;
  const launcherExit = opts?.requestLauncherEof ? Promise.withResolvers<void>() : undefined;

  const checkSpawnMeta = (): EnvelopeLaunchMeta | null => {
    const meta = opts?.readMeta?.() ?? null;
    if (meta) {
      if (cachedPid === null && typeof meta.pid === 'number' && meta.pid > 0) {
        cachedPid = meta.pid;
      }
      if (!spawnNotified && opts?.onChildSpawn) {
        spawnNotified = true;
        opts.onChildSpawn({ pid: meta.pid, args: meta.args });
      }
    }
    return meta;
  };
  checkSpawnMeta();

  const updateTaskState = (agentPath: readonly string[], events: readonly RuntimeEventBody[]): void => {
    for (const ev of events) {
      if (ev.type === 'task_started') {
        activeBgTasks.set(JSON.stringify([...agentPath, ev.taskId]), {
          background: ev.background === true,
          ambient: ev.ambient === true,
        });
      } else if (ev.type === 'task_updated') {
        const key = JSON.stringify([...agentPath, ev.taskId]);
        if (ev.status === 'completed' || ev.status === 'failed' || ev.status === 'stopped') {
          activeBgTasks.delete(key);
        } else if (ev.background !== undefined) {
          const cur = activeBgTasks.get(key) ?? { background: false, ambient: false };
          activeBgTasks.set(key, { background: ev.background, ambient: cur.ambient });
        }
      } else if (ev.type === 'task_ended') {
        activeBgTasks.delete(JSON.stringify([...agentPath, ev.taskId]));
      }
    }
  };

  stream.emitFrame({
    sessionId: rootSessionId,
    agentPath: [],
    receivedAt: Date.now(),
    frameType: 'oar/session_opened',
    native: { id: rootSessionId, resumed: Boolean(opts?.resumed) },
    events: [{ type: 'session_opened', externalSessionId: rootSessionId, resumed: Boolean(opts?.resumed) }],
  });

  let turnProcesses: ReturnType<typeof trackCodexEnvelopeTurn>;
  const unsub = oarSession.rawEvents(
    (raw) => {
      if (!spawnNotified) checkSpawnMeta();
      const receivedAt = typeof raw.receivedAt === 'number' ? raw.receivedAt : Date.now();
      const recordSessionId = typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : rootSessionId;
      const agentPath = Array.isArray(raw.agentPath) ? raw.agentPath.map(String) : [];
      // Some Claude frames only carry attribution on the native message.
      if (!agentPath.length && raw.kind === 'frame') {
        const native = asObj(asObj(raw.body)?.native);
        const parent = native?.parent_tool_use_id ?? native?.parentToolUseId;
        if (typeof parent === 'string' && parent.trim()) agentPath.push(parent.trim());
      }
      const spanId = typeof raw.spanId === 'string' && raw.spanId ? raw.spanId : undefined;
      const isRoot = recordSessionId === rootSessionId && agentPath.length === 0;

      if (raw.kind === 'frame' && raw.body && typeof raw.body === 'object') {
        const body = raw.body as Record<string, unknown>;
        const rawEvents = Array.isArray(body.events) ? body.events : [];
        const native = body.native ?? raw;
        const frameType = typeof body.type === 'string' ? body.type : undefined;
        const frameHasTurnEnded = rawEvents.some((e) => asObj(e)?.kind === 'turn_ended');
        const mapped = rawEvents
          .map((e) =>
            e && typeof e === 'object'
              ? mapper.mapEvent(e as Record<string, unknown>, {
                  sessionId: recordSessionId,
                  isRoot,
                  agentPath,
                  receivedAt,
                  native,
                  frameHasTurnEnded,
                  ...(frameType !== undefined ? { frameType } : {}),
                })
              : null,
          )
          .filter((e): e is RuntimeEventBody => e !== null);
        if (!mapped.some((e) => e.type === 'usage_updated')) {
          const stepUsage = mapper.extractAssistantStepUsage({
            sessionId: recordSessionId,
            isRoot,
            agentPath,
            receivedAt,
            native,
            frameHasTurnEnded,
          });
          if (stepUsage) mapped.push(stepUsage);
        }
        if (isRoot && turnProcesses && frameHasTurnEnded) {
          if (mapped.some(e => e.type === 'turn_ended' && e.outcome === 'cancelled')) turnProcesses.cancelled();
          turnProcesses = undefined;
        }
        updateTaskState(agentPath, mapped);
        stream.emitFrame({
          sessionId: recordSessionId,
          agentPath,
          ...(spanId !== undefined ? { spanId } : {}),
          receivedAt,
          frameType: typeof body.type === 'string' ? `oar/${body.type}` : 'oar/frame',
          native: scrub(capWireValue(native, true)),
          events: mapped,
        });
      } else if (raw.kind === 'request' && raw.direction === 'toRuntime' && raw.body && typeof raw.body === 'object') {
        const mappedBody = mapOarRequestBody(raw.body as Record<string, unknown>);
        if (mappedBody) {
          const translatedBody: ControlRequestBody =
            'inputId' in mappedBody && typeof mappedBody.inputId === 'string'
              ? { ...mappedBody, inputId: fromOarInputId(mappedBody.inputId) ?? mappedBody.inputId }
              : mappedBody;
          if (isRoot && translatedBody.op === 'prompt') {
            mapper.onRootPromptRequested(translatedBody.inputId);
            if (opts?.trackCodexProcesses) turnProcesses ??= trackCodexEnvelopeTurn(checkSpawnMeta());
          } else if (isRoot && translatedBody.op === 'abort') {
            turnProcesses?.abort();
          }
          stream.emitRequest({
            sessionId: recordSessionId,
            agentPath,
            ...(spanId !== undefined ? { spanId } : {}),
            receivedAt,
            id: typeof raw.id === 'string' && raw.id ? raw.id : randomUUID(),
            direction: 'toRuntime',
            body: scrub(translatedBody),
          });
        }
      } else if (raw.kind === 'response' && raw.body && typeof raw.body === 'object') {
        const body = raw.body as Record<string, unknown>;
        if (body.kind === 'exited') {
          if (isRoot) {
            activeBgTasks.clear();
            mapper.onRootExited();
            rootExitedEmitted = true;
            launcherExit?.resolve();
          }
          const exitCode = typeof body.code === 'number' ? body.code : null;
          const reason = typeof body.reason === 'string' && body.reason.trim() ? scrubText(body.reason) : undefined;
          const failure =
            (exitCode !== null && exitCode !== 0) || reason
              ? classifyFailure({ exitCode, ...(reason ? { message: reason } : {}) }, receivedAt)
              : undefined;
          stream.emitResponse({
            sessionId: recordSessionId,
            agentPath,
            ...(spanId !== undefined ? { spanId } : {}),
            receivedAt,
            requestId: typeof raw.requestId === 'string' && raw.requestId ? raw.requestId : 'exit',
            body: {
              status: 'exited',
              exitCode,
              signal: null,
              ...(failure ? { failure } : {}),
            },
          });
        }
      }
    },
    { sessionId: rootSessionId, afterSeq: -1 },
  );

  return {
    driverId,
    rootSessionId,
    externalSessionId: rootSessionId,
    readTranscript: opts?.readTranscript,
    capabilities,
    get pid(): number | null {
      if (cachedPid !== null) return cachedPid;
      checkSpawnMeta();
      return cachedPid;
    },
    get activeBackgroundTasks(): number {
      let count = 0;
      for (const entry of activeBgTasks.values()) {
        if (!entry.ambient && entry.background) count += 1;
      }
      return count;
    },
    async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
      return sendWithImageFallback((o) => oarSession.prompt(input.text, o), input);
    },
    ...(oarSession.steer
      ? {
          async steer(input: SteerInput): Promise<ControlOutcome> {
            return sendWithImageFallback((o) => oarSession.steer!(input.text, o), input);
          },
        }
      : {}),
    async queue(input: QueueInput): Promise<ControlOutcome> {
      return sendWithImageFallback((o) => oarSession.queue(input.text, o), input);
    },
    ...(oarSession.withdraw
      ? {
          async withdraw(inputId: string): Promise<ControlOutcome> {
            return mapOarControlOutcome(await oarSession.withdraw!(toOarInputId(inputId)), scrubber);
          },
        }
      : {}),
    async abort(_reason?: CancelReason): Promise<ControlOutcome> {
      return mapOarControlOutcome(await oarSession.abort(), scrubber);
    },
    ...(oarSession.stopTask
      ? {
          async stopTask(taskId: string): Promise<ControlOutcome> {
            return mapOarControlOutcome(await oarSession.stopTask!(taskId), scrubber);
          },
        }
      : {}),
    setInteractionHandler(handler: InteractionHandler | null): void {
      interactionHandler = handler;
      void interactionHandler;
    },
    subscribeRaw(observer: (record: RawRecord) => void, subscribeOpts?: RawSubscribeOptions): () => void {
      return stream.subscribeRaw(observer, subscribeOpts);
    },
    records: () => stream.records(),
    async dispose(): Promise<void> {
      activeBgTasks.clear();
      const timeoutMs = Math.max(1, opts?.disposeTimeoutMs ?? DEFAULT_EXTERNAL_OAR_DISPOSE_TIMEOUT_MS);
      // A Windows Pi launcher owns the Job Object or verified fallback sweep.
      // Let it deliver EOF and reap the tree before OAR disposes the exited
      // session. Otherwise OAR takes two extra serial WMI snapshots around EOF.
      // Use the same disposal timer and verified timeout reaper for both stages.
      const disposePromise = Promise.resolve().then(async () => {
        if (launcherExit && opts?.requestLauncherEof && !rootExitedEmitted) {
          try {
            opts.requestLauncherEof();
            await launcherExit.promise;
          } catch {
            // A missing control directory still permits OAR's normal stop.
          }
        }
        await oarSession.dispose();
      });
      disposePromise.catch(() => {});
      let timer: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;
      try {
        await Promise.race([
          disposePromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              resolve();
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);
        if (timedOut) {
          await opts?.onDisposeTimeout?.();
        }
      } finally {
        if (timer) clearTimeout(timer);
        // Always release OAR's resources, even if the reaper saw no exit event.
        launcherExit?.resolve();
        unsub();
        if (!rootExitedEmitted) {
          rootExitedEmitted = true;
          stream.emitResponse({
            sessionId: rootSessionId,
            agentPath: [],
            receivedAt: Date.now(),
            requestId: 'dispose',
            body: { status: 'exited', exitCode: 0, signal: null },
          });
        }
        stream.clear();
        mapper.clear();
        leafToOarInputId.clear();
        oarToLeafInputId.clear();
        await opts?.onDispose?.();
      }
    },
  };
}

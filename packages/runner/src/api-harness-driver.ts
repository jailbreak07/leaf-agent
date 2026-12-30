// First-class HTTP/SSE HarnessDriver wrapping @leaf/runner's pi-core ModelProvider
// (backed by @earendil-works/pi-ai) with 100% generic Base URL + API Key support.

import { randomUUID } from 'node:crypto';
import { parseTestForceDriver } from '../../platform/src/index.ts';
import {
  assertSupportedOpenOptions, classifyFailure, createHarnessSession, redactSecrets, redactValue,
  type CancelReason, type ClassifiedFailure, type ControlOutcome, type ControlRequestBody,
  type ControlResponseBody, type DriverInstallation, type HarnessCapabilities, type HarnessDriver,
  type HarnessOpenOptions, type HarnessSessionKernel, type HarnessSessionKernelOptions,
  type HarnessSessionSpi, type InteractionHandler, type NormalizedToolInput, type QueueInput,
  type RawRecord, type RawSubscribeOptions, type ResolvedPromptInput, type RetainedWindowStats,
  type RuntimeEventBody, type UsageSnapshot,
} from '../../harness/src/index.ts';
import {
  BoundedRawRecordBuffer,
  DEFAULT_MAX_HISTORY_BYTES,
  DEFAULT_MAX_HISTORY_MESSAGES,
  DEFAULT_MAX_RETAINED_ENTRIES,
  DEFAULT_MAX_TOTAL_CACHED_HISTORY_BYTES,
  DEFAULT_RETAINED_BYTES,
  appendBoundedHistoryMessage,
  enforceBoundedHistory,
  estimateHistoryBytes,
  sanitizeNonNegInt,
} from './harness-retention.ts';
import { toStrictIntCents } from './usage-accounting.ts';
import { normalizeReasoningEffort } from './harness-turn-helpers.ts';
import type { ToolCallSpec } from './pi-core/calls.ts';
import { classifyError, ProviderHttpError, StreamTruncatedError } from './pi-core/classify.ts';
import type { ToolDeclaration } from './pi-core/freeze.ts';
import {
  ContextWindowExceededError, DEFAULT_AISTUDIO_CONTEXT_WINDOW, KeyPoolExhaustedError,
} from './pi-core/key-pool.ts';
import { resolveModelDefaultContextWindow } from './pi-core/model-capabilities.ts';
import {
  createModelProvider, stripApiModelPrefix, type CommonProviderOptions, type ModelImageAttachment,
  type ModelMessage, type ModelProvider, type ModelProviderConfig, type ModelRequest, type ModelResponse, type PiAiRuntime, type StreamEvent,
} from './pi-core/provider.ts';
import {
  PROVIDER_KIND_ALIASES,
  buildModelProviderConfigForKind,
  hasNonOfficialProxyProvider,
  loadEffectiveProviderKeysEnv,
  readProviderEnvForKind,
  readProviderKeysFile,
  resolveDefaultProviderKeysFilePath,
  selectAutoConfiguredProviderKind,
  type RealApiProviderKind,
} from './provider-keys-resolver.ts';

export { resolveDefaultProviderKeysFilePath };

const API_MODEL_PREFIX_RE = /^api:/i;
const DEFAULT_MAX_STEPS = 16;
const DEFAULT_MAX_CACHED_SESSIONS = 64;
const DEFAULT_MUTATING_TOOL_RE =
  /(?:^|[_.:/-])(?:write|edit|patch|bash|shell|exec|delete|remove|rm|mv|move|rename|copy|save|update|put|diff|mkdir|touch|chmod|chown|create|append|replace|commit|push|terminal|run_command|notebook_edit)(?:$|[_.:/-])/i;

export type ApiProviderKind = 'openai' | 'anthropic' | 'gemini' | 'custom' | 'mock';
export interface ApiDriverInstallation extends DriverInstallation { readonly detail: string; }
export interface ApiToolExecutionContext { readonly signal: AbortSignal; readonly readOnly: boolean; }
export interface ApiToolExecutionResult { readonly output: string; readonly isError?: boolean; }
export type ApiToolExecutor = (call: ToolCallSpec, ctx: ApiToolExecutionContext) => Promise<ApiToolExecutionResult>;
export interface ApiProviderFactoryContext {
  readonly model: string; readonly upstreamModel: string; readonly env: NodeJS.ProcessEnv;
  readonly resolved: ResolvedApiProviderConfig; readonly openOptions: HarnessOpenOptions;
}
export interface ApiHarnessDriverOptions {
  readonly id?: string; readonly defaultEnv?: NodeJS.ProcessEnv; readonly defaultModel?: string;
  readonly defaultSystemPrompt?: string; readonly provider?: ModelProvider; readonly providerConfig?: ModelProviderConfig;
  readonly createProvider?: (ctx: ApiProviderFactoryContext) => ModelProvider | Promise<ModelProvider>;
  readonly piAiRuntime?: PiAiRuntime; readonly retry?: CommonProviderOptions['retry'];
  readonly headers?: Record<string, string>; readonly contextWindow?: number;
  readonly tools?: readonly ToolDeclaration[]; readonly executeTool?: ApiToolExecutor;
  readonly initialMessages?: readonly ModelMessage[]; readonly maxSteps?: number;
  readonly maxCachedSessions?: number;
  readonly maxHistoryMessages?: number; readonly maxHistoryBytes?: number;
  readonly maxTotalCachedHistoryBytes?: number;
  readonly maxRetainedEntries?: number; readonly maxRetainedBytes?: number;
  readonly readOnlyTools?: readonly string[]; readonly isMutatingTool?: (toolName: string) => boolean;
}
// A durable step can issue a compact summary or resample after a generation
// conflict. The driver owns streaming, cancellation and rounding across all
// of these calls. The transaction owns the atomic tool batch and its commit.
export type ApiGenerate = (request: ModelRequest) => Promise<ModelResponse>;
export type ApiDispatchTools = (
  calls: readonly ToolCallSpec[],
  execute: (call: ToolCallSpec, index: number) => Promise<ApiToolExecutionResult | null>,
) => Promise<boolean>;
export type ApiStepTransaction = (step: number, generate: ApiGenerate, dispatch: ApiDispatchTools) =>
  Promise<'continue' | { outcome: 'completed' | 'cancelled' | 'failed'; finalText?: string }>;

export interface ApiHarnessOpenOptions extends HarnessOpenOptions {
  /** Store-backed turns hydrate each request from the authoritative view. */
  readonly transaction?: { controller: AbortController; step: ApiStepTransaction };
  readonly contextWindow?: number;
  readonly initialMessages?: readonly ModelMessage[]; readonly tools?: readonly ToolDeclaration[];
  readonly executeTool?: ApiToolExecutor; readonly maxSteps?: number;
  readonly maxHistoryMessages?: number; readonly maxHistoryBytes?: number;
  readonly maxRetainedEntries?: number; readonly maxRetainedBytes?: number;
  readonly provider?: ModelProvider; readonly providerConfig?: ModelProviderConfig;
}
export interface ApiSessionCacheStats {
  readonly sessions: number;
  readonly totalHistoryBytes: number;
  readonly maxCachedSessions: number;
  readonly maxTotalCachedHistoryBytes: number;
  readonly maxHistoryMessages: number;
  readonly maxHistoryBytes: number;
}
export interface ResolveApiProviderConfigOptions {
  readonly model?: string | null; readonly env?: NodeJS.ProcessEnv; readonly providerConfig?: ModelProviderConfig;
  readonly piAiRuntime?: PiAiRuntime; readonly retry?: CommonProviderOptions['retry'];
  readonly headers?: Record<string, string>; readonly contextWindow?: number;
}
export interface ResolvedApiProviderConfig {
  readonly kind: ApiProviderKind; readonly config: ModelProviderConfig; readonly upstreamModel?: string;
  readonly baseUrl?: string; readonly apiMode?: 'chat' | 'responses' | 'anthropic';
  readonly contextWindow: number; readonly hasCredentials: boolean;
}

export const API_HARNESS_CAPABILITIES: HarnessCapabilities = {
  transport: 'http-sse', supportsResume: true, supportsFork: false, supportsSteer: 'cancel_resend',
  supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: false,
  supportsLiveModelSwitch: false, supportsLiveEffortSwitch: false, supportsLivePermissionSwitch: false,
  supportsNativeSandbox: false, attribution: 'none', queue: { durable: false },
  refusedOptions: {
    fork: 'api driver does not support session forking', mcpServers: 'api driver does not manage MCP servers directly',
    mcpServerCredentials: 'api driver does not accept inline MCP server credentials', additionalDirectories: 'api driver does not support additionalDirectories',
    outputSchema: 'api driver does not enforce structured outputSchema', nativePermissions: 'api driver does not support interactive native permission prompts',
    userQuestions: 'api driver does not support interactive user questions', ephemeral: 'api driver does not spawn isolated ephemeral home directories',
  },
  resumeSemantics: { systemPrompt: 'immediate', model: 'immediate', cwdEnforced: false },
};

const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);
const parsePositiveInt = (v: unknown): number | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;
  if (typeof v === 'string' && v.trim().length > 0) {
    const n = Number(v.trim());
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
  }
  return undefined;
};
const defaultContextWindowForKind = (
  kind: ApiProviderKind,
  model?: string,
  baseUrl?: string,
): number =>
  resolveModelDefaultContextWindow(kind, model, {
    baseUrl,
    defaultAiStudioWindow: DEFAULT_AISTUDIO_CONTEXT_WINDOW,
  });
const isDefaultMutatingTool = (name: string): boolean =>
  DEFAULT_MUTATING_TOOL_RE.test(name.trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
const isAbortError = (err: unknown): boolean =>
  err instanceof Error && (err.name === 'AbortError' || ['ABORT_ERR', 'ERR_CANCELED'].includes((err as Error & { code?: string }).code ?? ''));

export function normalizeApiHarnessModelName(rawModel: string | null | undefined): string | undefined {
  const trimmed = nonEmpty(rawModel);
  if (!trimmed) return undefined;
  return stripApiModelPrefix(trimmed) || undefined;
}
function parseModelPrefixKind(rawModel: string | null | undefined): ApiProviderKind | undefined {
  const norm = normalizeApiHarnessModelName(rawModel);
  if (!norm) return undefined;
  const slash = norm.indexOf('/');
  if (slash <= 0) return undefined;
  const prefix = norm.slice(0, slash).trim().toLowerCase();
  if (prefix === 'mock') return 'mock';
  return PROVIDER_KIND_ALIASES[prefix] ?? 'custom';
}
function inferUnconfiguredFallbackKind(rawModel: string | null | undefined): RealApiProviderKind {
  const norm = normalizeApiHarnessModelName(rawModel)?.trim().toLowerCase();
  if (!norm) return 'openai';
  if (norm.startsWith('claude-') || norm === 'claude') return 'anthropic';
  if (norm.startsWith('gemini-') || norm === 'gemini') return 'gemini';
  return 'openai';
}
function resolveUpstreamModel(rawModel: string | null | undefined, kind: ApiProviderKind): string | undefined {
  const norm = normalizeApiHarnessModelName(rawModel);
  if (!norm) return undefined;
  const slash = norm.indexOf('/');
  if (slash <= 0) return norm;
  const prefix = norm.slice(0, slash).trim().toLowerCase();
  const rest = norm.slice(slash + 1).trim() || norm;
  if (kind === 'custom') return prefix === 'custom' || prefix === 'openai-compatible' ? rest : norm;
  if (kind === 'mock') return prefix === 'mock' ? rest : norm;
  return PROVIDER_KIND_ALIASES[prefix] === kind ? rest : norm;
}
export function resolveApiProviderConfigFromEnv(opts: ResolveApiProviderConfigOptions = {}): ResolvedApiProviderConfig {
  const env = opts.env ?? process.env;
  if (opts.providerConfig) {
    const pc = opts.providerConfig;
    if (pc.kind === 'mock') {
      const contextWindow = parsePositiveInt(opts.contextWindow) ?? parsePositiveInt(env.LEAF_CONTEXT_WINDOW) ?? defaultContextWindowForKind('mock');
      return { kind: 'mock', config: pc, upstreamModel: resolveUpstreamModel(opts.model, 'mock'), contextWindow, hasCredentials: true };
    }
    const kind: RealApiProviderKind = pc.kind === 'openai-compatible' ? 'custom' : pc.kind;
    const rawEffectiveEnv = pc.env ?? env;
    const { fileData, effectiveEnv } = loadEffectiveProviderKeysEnv(
      rawEffectiveEnv,
      Boolean(pc.env || opts.env !== undefined),
    );
    const envInfo = readProviderEnvForKind(kind, effectiveEnv, fileData);
    const resolvedBaseUrl = nonEmpty(pc.baseUrl) ?? envInfo.baseUrl;
    const upstreamModel = resolveUpstreamModel(opts.model, kind);
    const resolvedContextWindow =
      parsePositiveInt(opts.contextWindow) ??
      parsePositiveInt(pc.contextWindow) ??
      parsePositiveInt(effectiveEnv.LEAF_CONTEXT_WINDOW) ??
      defaultContextWindowForKind(kind, upstreamModel, resolvedBaseUrl);
    const mergedHeaders =
      envInfo.fileEntry?.headers || opts.headers || pc.headers
        ? { ...(envInfo.fileEntry?.headers ?? {}), ...(opts.headers ?? {}), ...(pc.headers ?? {}) }
        : undefined;
    const hasExplicitPool =
      Boolean(pc.keyPool && pc.keyPool.snapshot().totalSlots > 0) ||
      Boolean(
        pc.keyPoolConfig &&
          ((pc.keyPoolConfig.slots && pc.keyPoolConfig.slots.length > 0) ||
            (pc.keyPoolConfig.configPath && readProviderKeysFile(pc.keyPoolConfig.configPath, effectiveEnv).kinds.length > 0) ||
            (pc.keyPoolConfig.envKeysVar && nonEmpty(effectiveEnv[pc.keyPoolConfig.envKeysVar]))),
      );
    const needsInlineFileKey =
      !nonEmpty(pc.apiKey) &&
      !hasExplicitPool &&
      !envInfo.hasEnvCreds &&
      !envInfo.fileEntry?.hasSlots &&
      Boolean(envInfo.fileEntry?.apiKey);
    const explicitPcApiMode = 'apiMode' in pc && pc.apiMode !== undefined ? pc.apiMode : undefined;
    const resolvedApiMode = explicitPcApiMode ?? envInfo.apiMode;
    const config = {
      ...pc,
      env: effectiveEnv,
      contextWindow: resolvedContextWindow,
      ...(resolvedBaseUrl && !nonEmpty(pc.baseUrl) ? { baseUrl: resolvedBaseUrl } : {}),
      ...(envInfo.apiMode && !explicitPcApiMode ? { apiMode: envInfo.apiMode } : {}),
      ...(needsInlineFileKey ? { apiKey: envInfo.fileEntry!.apiKey } : {}),
      ...(opts.piAiRuntime && !pc.piAiRuntime ? { piAiRuntime: opts.piAiRuntime } : {}),
      ...(opts.retry !== undefined && pc.retry === undefined ? { retry: opts.retry } : {}),
      ...(mergedHeaders ? { headers: mergedHeaders } : {}),
    } as ModelProviderConfig;
    const hasEnvCredsForPc =
      kind === 'custom'
        ? Boolean((resolvedBaseUrl && (envInfo.apiKey || nonEmpty(effectiveEnv.LEAF_CUSTOM_KEYS))) || fileData.kinds.includes('custom'))
        : envInfo.hasCreds;
    const hasCredentials = Boolean(nonEmpty(pc.apiKey) || hasExplicitPool || hasEnvCredsForPc);
    return {
      kind, config, upstreamModel: resolveUpstreamModel(opts.model, kind), baseUrl: resolvedBaseUrl,
      apiMode: resolvedApiMode, contextWindow: resolvedContextWindow, hasCredentials,
    };
  }
  const { fileData, effectiveEnv } = loadEffectiveProviderKeysEnv(env, opts.env !== undefined);
  const forcedTest = parseTestForceDriver(effectiveEnv.LEAF_TEST_FORCE_DRIVER);
  const explicitEnv =
    (forcedTest?.kind === 'mock'
      ? 'mock'
      : forcedTest?.kind === 'api' && forcedTest.apiProviderHint
        ? forcedTest.apiProviderHint
        : undefined) ?? nonEmpty(effectiveEnv.LEAF_MODEL_PROVIDER)?.toLowerCase();
  const explicitKind: ApiProviderKind | undefined =
    explicitEnv === 'mock' ? 'mock' : explicitEnv ? PROVIDER_KIND_ALIASES[explicitEnv] : undefined;
  const modelPrefixKind = parseModelPrefixKind(opts.model);
  const autoEnvKind = selectAutoConfiguredProviderKind(effectiveEnv, fileData);
  let kind: ApiProviderKind;
  if (explicitKind) {
    kind = explicitKind;
  } else if (modelPrefixKind === 'mock') {
    kind = 'mock';
  } else if (autoEnvKind === 'custom') {
    // A relay's model ID can start with an official provider even when its key is still installed.
    kind = 'custom';
  } else if (modelPrefixKind) {
    const prefixHasCreds = readProviderEnvForKind(modelPrefixKind, effectiveEnv, fileData).hasCreds;
    if (prefixHasCreds) {
      kind = modelPrefixKind;
    } else if (hasNonOfficialProxyProvider('custom', effectiveEnv, fileData)) {
      kind = 'custom';
    } else if (autoEnvKind && hasNonOfficialProxyProvider(autoEnvKind, effectiveEnv, fileData)) {
      kind = autoEnvKind;
    } else {
      kind = modelPrefixKind;
    }
  } else {
    kind = autoEnvKind ?? inferUnconfiguredFallbackKind(opts.model);
  }
  const upstreamModel = resolveUpstreamModel(opts.model, kind);
  if (kind === 'mock') {
    const resolvedContextWindow =
      parsePositiveInt(opts.contextWindow) ??
      parsePositiveInt(effectiveEnv.LEAF_CONTEXT_WINDOW) ??
      defaultContextWindowForKind('mock', upstreamModel);
    return {
      kind: 'mock', config: { kind: 'mock', steps: [{ text: 'ok' }] },
      upstreamModel, contextWindow: resolvedContextWindow, hasCredentials: explicitKind === 'mock' || modelPrefixKind === 'mock',
    };
  }
  const preliminaryEnvInfo = readProviderEnvForKind(kind, effectiveEnv, fileData);
  const resolvedContextWindow =
    parsePositiveInt(opts.contextWindow) ??
    parsePositiveInt(effectiveEnv.LEAF_CONTEXT_WINDOW) ??
    defaultContextWindowForKind(kind, upstreamModel, preliminaryEnvInfo.baseUrl);
  // Leave apiKey unset when resolving from env/slots so createModelProvider prefers KeyPool failover (LEAF_PROVIDER_KEYS_FILE / LEAF_*_KEYS) and falls back to single env key automatically.
  const { envInfo, config } = buildModelProviderConfigForKind({
    kind,
    effectiveEnv,
    fileData,
    contextWindow: resolvedContextWindow,
    piAiRuntime: opts.piAiRuntime,
    retry: opts.retry,
    headers: opts.headers,
  });
  return {
    kind,
    config,
    upstreamModel,
    baseUrl: envInfo.baseUrl,
    apiMode: envInfo.apiMode,
    contextWindow: resolvedContextWindow,
    hasCredentials: envInfo.hasCreds,
  };
}
function classifyApiError(err: unknown): ClassifiedFailure {
  if (err instanceof ContextWindowExceededError) {
    return {
      kind: 'context_length', message: redactSecrets(err.message),
      retryable: false, code: 'CONTEXT_WINDOW_EXCEEDED',
    };
  }
  if (err instanceof KeyPoolExhaustedError) {
    const { kind, retryable, retryAfterMs } = classifyError(err);
    if (retryable) {
      return {
        kind: kind === 'transport' ? 'provider' : 'rate_limited',
        message: redactSecrets(err.message), retryable: true, code: 'KEY_POOL_EXHAUSTED',
        ...(retryAfterMs !== undefined ? { retryAfterMs, resetsAtMs: Date.now() + retryAfterMs } : {}),
      };
    }
    return {
      kind: 'auth', message: redactSecrets(err.message), retryable: false,
      code: 'KEY_POOL_EXHAUSTED', credential: err.slots.length === 0 ? 'missing' : 'rejected',
    };
  }
  if (err instanceof ProviderHttpError) {
    const base = classifyFailure({ message: err.message, httpStatus: err.status });
    return err.retryAfterMs !== undefined && base.retryAfterMs === undefined
      ? { ...base, retryAfterMs: err.retryAfterMs, resetsAtMs: Date.now() + err.retryAfterMs } : base;
  }
  if (err instanceof StreamTruncatedError) return classifyFailure({ message: `${err.message} (upstream network error)`, code: err.reason });
  return classifyFailure(err);
}
function normalizeToolInput(args: Record<string, unknown> | undefined): NormalizedToolInput {
  const raw = redactValue(args ?? {}) as Record<string, unknown>;
  const command = nonEmpty(raw.command ?? raw.cmd ?? raw.CommandLine), filePath = nonEmpty(raw.path ?? raw.file_path ?? raw.filePath ?? raw.Path);
  return { raw, ...(command ? { command } : {}), ...(filePath ? { filePath } : {}) };
}
function artifactsToImages(input: ResolvedPromptInput): ModelImageAttachment[] {
  const out: ModelImageAttachment[] = [];
  for (const art of input.artifacts ?? []) {
    if (art.kind !== 'image' && !art.mimeType?.startsWith('image/')) continue;
    if (art.uri?.startsWith('data:')) out.push({ type: 'image', imageProfile: 'screen-v2', mimeType: art.mimeType, dataUrl: art.uri });
    else if (art.path) out.push({ type: 'image', imageProfile: 'screen-v2', mimeType: art.mimeType, localPath: art.path });
    else if (art.uri) out.push({ type: 'image', mimeType: art.mimeType, url: art.uri });
  }
  return out;
}

interface ApiSessionInit {
  transaction?: ApiHarnessOpenOptions['transaction'];
  driverId: string; sessionId: string; resumed: boolean; provider: ModelProvider; model: string; upstreamModel: string;
  systemPrompt: string; effort?: ApiHarnessOpenOptions['effort']; maxTokens?: number;
  permissionMode?: ApiHarnessOpenOptions['permissionMode']; sandboxMode?: ApiHarnessOpenOptions['sandboxMode'];
  interactionMode?: ApiHarnessOpenOptions['interactionMode']; contextWindow: number; maxSteps: number;
  tools: readonly ToolDeclaration[]; disallowedTools?: readonly string[]; readOnlyTools?: readonly string[];
  isMutatingTool?: (toolName: string) => boolean; executeTool?: ApiToolExecutor; history: ModelMessage[];
  maxHistoryMessages?: number; maxHistoryBytes?: number;
  maxRetainedEntries?: number; maxRetainedBytes?: number;
  onHistoryUpdated?: (bytes: number) => void;
}
type StoredApiSessionConfig = Omit<ApiSessionInit, 'history' | 'onHistoryUpdated'>;
interface ActiveApiTurn { readonly inputId: string; cancelled: boolean; readonly abortController: AbortController; readonly donePromise: Promise<void>; }

export class ApiHarnessSessionSpi implements HarnessSessionSpi {
  readonly driverId: string;
  readonly externalSessionId: string;
  readonly capabilities = API_HARNESS_CAPABILITIES;
  private readonly cfg: StoredApiSessionConfig; private readonly isReadOnly: boolean;
  private readonly disallowedTools: ReadonlySet<string>; private readonly readOnlyAllowlist: ReadonlySet<string> | null;
  private readonly allowedTools: readonly ToolDeclaration[]; private seq = 0; private disposed = false;
  private readonly retained: BoundedRawRecordBuffer; private readonly observers = new Set<(rec: RawRecord) => void>();
  private readonly pendingQueue: QueueInput[] = []; private activeTurn: ActiveApiTurn | null = null;
  private interactionHandler: InteractionHandler | null = null;
  private history: ModelMessage[];
  private readonly maxHistoryMessages: number;
  private readonly maxHistoryBytes: number;
  private historyBytes = 0;
  private onHistoryUpdated: ((bytes: number) => void) | null;

  constructor(cfg: ApiSessionInit) {
    const { history, onHistoryUpdated, ...storedCfg } = cfg;
    this.cfg = { ...storedCfg, maxSteps: Math.max(1, cfg.maxSteps) };
    this.driverId = cfg.driverId; this.externalSessionId = cfg.sessionId;
    this.isReadOnly = cfg.sandboxMode === 'read_only' || cfg.interactionMode === 'plan';
    this.disallowedTools = new Set((cfg.disallowedTools ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean));
    this.readOnlyAllowlist = cfg.readOnlyTools ? new Set(cfg.readOnlyTools.map((t) => t.trim().toLowerCase()).filter(Boolean)) : null;
    this.allowedTools = cfg.tools.filter((t) => this.getBlockedToolReason(t.name) === null);
    this.retained = new BoundedRawRecordBuffer({
      maxBytes: cfg.maxRetainedBytes ?? DEFAULT_RETAINED_BYTES,
      maxEntries: cfg.maxRetainedEntries ?? DEFAULT_MAX_RETAINED_ENTRIES,
    });
    this.maxHistoryMessages = sanitizeNonNegInt(cfg.maxHistoryMessages, DEFAULT_MAX_HISTORY_MESSAGES);
    this.maxHistoryBytes = sanitizeNonNegInt(cfg.maxHistoryBytes, DEFAULT_MAX_HISTORY_BYTES);
    this.history = history;
    this.onHistoryUpdated = onHistoryUpdated ?? null;
    this.historyBytes = enforceBoundedHistory(this.history, {
      maxMessages: this.maxHistoryMessages,
      maxBytes: this.maxHistoryBytes,
    });
    this.onHistoryUpdated?.(this.historyBytes);
    this.emit('frame', 'api/session_opened', { sessionId: this.externalSessionId, resumed: cfg.resumed, providerKind: cfg.provider.kind, model: cfg.model }, [
      { type: 'session_opened', externalSessionId: this.externalSessionId, resumed: cfg.resumed },
      { type: 'config_updated', model: cfg.model, ...(cfg.effort ? { effort: cfg.effort } : {}), mode: cfg.permissionMode ?? 'auto', agentInitiated: false },
    ]);
  }

  messages(): readonly ModelMessage[] { return [...this.history]; }
  setInteractionHandler(handler: InteractionHandler | null): void { this.interactionHandler = handler; }
  getInteractionHandler(): InteractionHandler | null { return this.interactionHandler; }
  records(): readonly RawRecord[] { return this.retained.records(); }
  retainedStats(): RetainedWindowStats { return this.retained.stats(this.seq); }
  historyStats(): { readonly messages: number; readonly bytes: number; readonly maxMessages: number; readonly maxBytes: number } {
    return { messages: this.history.length, bytes: this.historyBytes, maxMessages: this.maxHistoryMessages, maxBytes: this.maxHistoryBytes };
  }
  cancel(reason: CancelReason = 'stop'): Promise<ControlOutcome> { return this.abort(reason); }
  close(): Promise<void> { return this.dispose(); }

  subscribeRaw(observer: (record: RawRecord) => void, opts?: RawSubscribeOptions): () => void {
    if (this.disposed) return () => {};
    const afterSeq = opts?.afterSeq, highWater = this.seq;
    this.observers.add(observer);
    if (afterSeq !== undefined && !Number.isNaN(afterSeq)) {
      const gap = opts?.onGap ? this.retained.checkReplayGap(afterSeq, highWater) : null;
      if (gap && opts?.onGap) try { opts.onGap(gap); } catch { /* isolate */ }
      for (const rec of this.retained.sliceAfter(afterSeq, highWater)) {
        if (!this.observers.has(observer)) break;
        try { observer(rec); } catch { /* isolate */ }
      }
    }
    return () => { this.observers.delete(observer); };
  }

  async prompt(input: ResolvedPromptInput): Promise<ControlOutcome> {
    if (this.disposed) return { ok: false, code: 'unreachable', message: 'Session is disposed', requestId: input.inputId };
    if (this.activeTurn) return { ok: false, code: 'busy', message: 'API turn is already running', requestId: input.inputId };
    this.emitCtrl('request', input.inputId, { op: 'prompt', inputId: input.inputId, text: input.text, ...(input.artifacts ? { artifacts: input.artifacts } : {}) });
    const transaction = this.cfg.transaction?.step;
    const abortController = this.cfg.transaction?.controller ?? new AbortController();
    let resolveDone!: () => void;
    const turn: ActiveApiTurn = { inputId: input.inputId, cancelled: false, abortController, donePromise: new Promise<void>((r) => { resolveDone = r; }) };
    this.activeTurn = turn;
    const onCallerAbort = () => { turn.cancelled = true; abortController.abort(input.signal?.reason ?? 'stop'); };
    if (input.signal) { if (input.signal.aborted) onCallerAbort(); else input.signal.addEventListener('abort', onCallerAbort, { once: true }); }
    this.emit('frame', 'api/turn_started', { inputId: input.inputId }, [{ type: 'turn_started', inputId: input.inputId }]);
    this.emitCtrl('response', input.inputId, { status: 'accepted' });
    const completion = this.runTurn(turn, input, transaction).finally(() => {
      input.signal?.removeEventListener('abort', onCallerAbort);
      if (this.activeTurn === turn) this.activeTurn = null;
      resolveDone();
      if (!this.disposed && this.pendingQueue.length > 0) setImmediate(() => this.drainQueue());
    });
    // A store-backed prompt owns a lease. Return only after its last commit or
    // rollback and propagate the original typed error to the retry policy.
    if (transaction) await completion;
    return { ok: true, requestId: input.inputId };
  }

  async queue(input: QueueInput): Promise<ControlOutcome> {
    if (this.disposed) return { ok: false, code: 'unreachable', message: 'Session is disposed', requestId: input.inputId };
    this.emitCtrl('request', input.inputId, { op: 'queue', inputId: input.inputId, text: input.text });
    this.pendingQueue.push(input); this.emitCtrl('response', input.inputId, { status: 'accepted' });
    if (!this.activeTurn) setImmediate(() => this.drainQueue());
    return { ok: true, requestId: input.inputId };
  }
  async withdraw(inputId: string): Promise<ControlOutcome> {
    this.emitCtrl('request', inputId, { op: 'withdraw', inputId });
    const idx = this.pendingQueue.findIndex((item) => item.inputId === inputId);
    if (idx === -1) {
      const msg = `Input "${inputId}" is not queued`;
      this.emitCtrl('response', inputId, { status: 'rejected', code: 'not_queued', message: msg });
      return { ok: false, code: 'not_queued', message: msg, requestId: inputId };
    }
    this.pendingQueue.splice(idx, 1); this.emitCtrl('response', inputId, { status: 'accepted' });
    return { ok: true, requestId: inputId };
  }
  async abort(reason: CancelReason = 'stop'): Promise<ControlOutcome> {
    const requestId = randomUUID(), turn = this.activeTurn;
    this.emitCtrl('request', requestId, { op: 'abort', reason });
    if (!turn) { this.emitCtrl('response', requestId, { status: 'accepted', data: { noActiveTurn: true } }); return { ok: true, code: 'no_active_turn', message: 'No active turn to abort', requestId }; }
    turn.cancelled = true; turn.abortController.abort(reason); await turn.donePromise;
    this.emitCtrl('response', requestId, { status: 'accepted' });
    return { ok: true, requestId };
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true; this.pendingQueue.length = 0;
    if (this.activeTurn) { this.activeTurn.cancelled = true; this.activeTurn.abortController.abort('close'); await this.activeTurn.donePromise; }
    this.emitCtrl('response', 'dispose', { status: 'exited', exitCode: 0, signal: null });
    this.observers.clear();
    this.retained.clear();
    this.interactionHandler = null;
    this.cfg.transaction = undefined;
    this.onHistoryUpdated = null;
    this.history = [];
    this.historyBytes = 0;
  }

  private isMutatingToolName(name: string): boolean {
    if (this.cfg.isMutatingTool) return this.cfg.isMutatingTool(name);
    return this.readOnlyAllowlist ? !this.readOnlyAllowlist.has(name.trim().toLowerCase()) : isDefaultMutatingTool(name);
  }
  private getBlockedToolReason(name: string): string | null {
    if (this.disallowedTools.has(name.trim().toLowerCase())) return `Tool "${name}" is disallowed by session configuration`;
    if (this.isReadOnly && this.isMutatingToolName(name)) return `Tool "${name}" is blocked in read_only sandbox mode`;
    return null;
  }
  private finishTurn(turn: ActiveApiTurn, native: unknown, ev: Extract<RuntimeEventBody, { type: 'turn_ended' }>): void {
    if (this.activeTurn === turn) this.activeTurn = null;
    this.emit('frame', 'api/turn_ended', native, [ev]);
  }

  private pushHistoryMessage(msg: ModelMessage): void {
    this.historyBytes = appendBoundedHistoryMessage(this.history, msg, {
      maxMessages: this.maxHistoryMessages,
      maxBytes: this.maxHistoryBytes,
    });
    this.onHistoryUpdated?.(this.historyBytes);
  }
  private restoreHistory(prior: readonly ModelMessage[]): void {
    this.history.splice(0, this.history.length, ...prior);
    this.historyBytes = estimateHistoryBytes(this.history);
    this.onHistoryUpdated?.(this.historyBytes);
  }

  private async runTurn(turn: ActiveApiTurn, input: ResolvedPromptInput, transaction?: ApiStepTransaction): Promise<void> {
    const priorHistory = [...this.history];
    const isCancelled = () => turn.cancelled || turn.abortController.signal.aborted;
    const cancelTurn = () => { this.restoreHistory(priorHistory); this.finishTurn(turn, { outcome: 'cancelled' }, { type: 'turn_ended', outcome: 'cancelled' }); };
    if (!transaction) {
      if (isCancelled()) {
        await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));
        cancelTurn();
        return;
      }
      const images = artifactsToImages(input);
      this.pushHistoryMessage({ role: 'user', content: input.text, ...(images.length > 0 ? { images } : {}) });
    }
    try {
      for (let step = 0; step < this.cfg.maxSteps; step += 1) {
        if (!transaction && isCancelled()) { cancelTurn(); return; }
        const generate: ApiGenerate = async (request) => {
          let textLength = 0, thinkingLength = 0;
          const resp = await this.cfg.provider.generate({
            ...request,
            ...(request.stream ? {
              onEvent: (ev: StreamEvent) => {
                request.onEvent?.(ev);
                if (isCancelled()) return;
                if (ev.type === 'stream_reset') {
                  this.emit('frame', 'api/stream_reset', { step }, [{ type: ev.type, textLength, thinkingLength }]);
                  textLength = thinkingLength = 0;
                  return;
                }
                if (ev.type === 'thinking_delta' && ev.text) thinkingLength += ev.text.length;
                else if (ev.type === 'text_delta' && ev.text) textLength += ev.text.length;
                else return;
                this.emit('frame', `api/${ev.type}`, { step, text: ev.text }, [{ type: ev.type, text: ev.text }]);
              },
            } : {}),
          }, turn.abortController.signal);
          if (!transaction && (isCancelled() || resp.stopReason === 'aborted')) return resp;
          if (request.stream && !thinkingLength && resp.thinking) this.emit('frame', 'api/thinking_delta', { step, text: resp.thinking }, [{ type: 'thinking_delta', text: resp.thinking }]);
          if (request.stream && !textLength && resp.text) this.emit('frame', 'api/text_delta', { step, text: resp.text }, [{ type: 'text_delta', text: resp.text }]);
          const cacheRead = resp.usage.cacheReadTokens ?? 0, cacheWrite = resp.usage.cacheWriteTokens ?? 0;
          const contextTokens = Math.max(resp.usage.inputTokens, cacheRead + cacheWrite);
          const { billingMode, rawCostCents, costCents } = resp.usage;
          const exact = typeof rawCostCents === 'number' && Number.isFinite(rawCostCents) && rawCostCents >= 0;
          const amount = exact ? rawCostCents : costCents;
          const increment = billingMode === 'local_free' || !Number.isFinite(amount) || amount < 0
            ? 0 : Math.round(amount * 1e6) / 1e6;
          const stepCostCents = toStrictIntCents(increment);
          const usage: UsageSnapshot = {
            inputTokens: resp.usage.inputTokens, outputTokens: resp.usage.outputTokens, cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite, totalTokens: contextTokens + resp.usage.outputTokens,
            contextTokens, usageKind: 'step', costCents: increment,
          };
          this.emit(
            'frame',
            'api/usage',
            { step, usage, ...(resp.usage.billingMode ? { billingMode: resp.usage.billingMode } : {}) },
            [{ type: 'usage_updated', usage, usageKind: 'step', contextTokens, contextWindow: this.cfg.contextWindow }],
          );
          return { ...resp, usage: { ...resp.usage, rawCostCents: increment, costCents: stepCostCents } };
        };
        // Durable batches must seal every remaining call even after cancellation.
        const dispatch: ApiDispatchTools = async (calls, execute) => {
          for (const [index, call] of calls.entries()) {
            if (!transaction && isCancelled()) return false;
            const inputNorm = normalizeToolInput(call.args);
            this.emit('frame', 'api/tool_started', { step, callId: call.callId, toolName: call.tool, input: inputNorm.raw }, [
              { type: 'tool_started', callId: call.callId, toolName: call.tool, writing: this.isMutatingToolName(call.tool), input: inputNorm },
            ]);
            const res = await execute(call, index);
            if (res === null || (!transaction && isCancelled())) return false;
            const safeOut = redactSecrets(res.output ?? ''), isError = Boolean(res.isError);
            this.emit('frame', 'api/tool_ended', { step, callId: call.callId, toolName: call.tool, isError }, [{
              type: 'tool_ended', callId: call.callId, toolName: call.tool,
              output: { raw: safeOut, ...(isError ? { stderr: safeOut, exitCode: 1, isError: true } : { stdout: safeOut, exitCode: 0, isError: false }) },
            }]);
            if (!transaction) this.pushHistoryMessage({ role: 'tool', toolCallId: call.callId, toolName: call.tool, content: safeOut });
          }
          return true;
        };
        if (transaction) {
          const result = await transaction(step + 1, generate, dispatch);
          if (result === 'continue') continue;
          this.finishTurn(turn, result, { type: 'turn_ended', ...result });
          return;
        }
        const apiEffort = normalizeReasoningEffort(this.cfg.effort);
        const req: ModelRequest = {
          model: this.cfg.upstreamModel, system: this.cfg.systemPrompt, messages: [...this.history],
          tools: this.allowedTools, sessionId: this.externalSessionId, stream: true,
          ...(this.cfg.maxTokens !== undefined ? { maxTokens: this.cfg.maxTokens } : {}),
          ...(apiEffort ? { reasoningEffort: apiEffort } : {}),
        };
        const resp = await generate(req);
        if (isCancelled() || resp.stopReason === 'aborted') { cancelTurn(); return; }
        this.pushHistoryMessage({ role: 'assistant', content: resp.text, ...(resp.replay ? { replay: resp.replay } : {}), ...(resp.toolCalls.length > 0 ? { toolCalls: resp.toolCalls } : {}) });
        if (resp.stopReason !== 'tool_calls' || resp.toolCalls.length === 0) {
          if (resp.stopReason === 'length') {
            this.restoreHistory(priorHistory);
            const failure = classifyFailure({
              message: 'Model output truncated: reached max output tokens limit (stopReason=length)',
              code: 'OUTPUT_TRUNCATED',
            });
            this.finishTurn(
              turn,
              { outcome: 'failed', step, stopReason: resp.stopReason, failure },
              { type: 'turn_ended', outcome: 'failed', failure },
            );
            return;
          }
          this.finishTurn(turn, { outcome: 'completed', step, stopReason: resp.stopReason }, { type: 'turn_ended', outcome: 'completed', finalText: resp.text });
          return;
        }
        if (!await dispatch(resp.toolCalls, (call) => this.invokeToolCall(call, turn))) { cancelTurn(); return; }
      }
      this.restoreHistory(priorHistory);
      const failure = classifyFailure({ message: `API turn exceeded maxSteps (${this.cfg.maxSteps})`, code: 'MAX_STEPS_EXCEEDED' });
      this.finishTurn(turn, { outcome: 'failed', failure }, { type: 'turn_ended', outcome: 'failed', failure });
    } catch (err) {
      if (isCancelled() || isAbortError(err)) {
        cancelTurn();
        if (transaction) throw err;
        return;
      }
      this.restoreHistory(priorHistory);
      const failure = classifyApiError(err), outcome = failure.kind === 'cancelled' ? 'cancelled' : 'failed';
      this.finishTurn(turn, { outcome, failure }, { type: 'turn_ended', outcome, ...(outcome === 'failed' ? { failure } : {}) });
      if (transaction) throw err;
    }
  }

  private async invokeToolCall(call: ToolCallSpec, turn: ActiveApiTurn): Promise<ApiToolExecutionResult | null> {
    const blocked = this.getBlockedToolReason(call.tool);
    if (blocked) return { output: blocked, isError: true };
    if (!this.cfg.executeTool) return { output: `Tool "${call.tool}" cannot be executed: no tool executor configured`, isError: true };
    try { return await this.cfg.executeTool(call, { signal: turn.abortController.signal, readOnly: this.isReadOnly }); }
    catch (err) { return turn.cancelled || turn.abortController.signal.aborted || isAbortError(err) ? null : { output: redactSecrets(err instanceof Error ? err.message : String(err)), isError: true }; }
  }
  private drainQueue(): void { if (!this.disposed && !this.activeTurn && this.pendingQueue.length > 0) void this.prompt(this.pendingQueue.shift()!); }
  private emit(_kind: 'frame', frameType: string, native: unknown, events: readonly RuntimeEventBody[]): void {
    this.pushRecord({ kind: 'frame', sessionId: this.externalSessionId, agentPath: [], seq: ++this.seq, receivedAt: Date.now(), frameType, native, events });
  }
  private emitCtrl(kind: 'request', id: string, body: ControlRequestBody): void;
  private emitCtrl(kind: 'response', id: string, body: ControlResponseBody): void;
  private emitCtrl(kind: 'request' | 'response', id: string, body: ControlRequestBody | ControlResponseBody): void {
    const env = { sessionId: this.externalSessionId, agentPath: [] as readonly string[], seq: ++this.seq, receivedAt: Date.now() };
    this.pushRecord(kind === 'request' ? { kind: 'request', ...env, id, direction: 'toRuntime', body: body as ControlRequestBody } : { kind: 'response', ...env, requestId: id, body: body as ControlResponseBody });
  }
  private pushRecord(record: RawRecord): void {
    if (!this.disposed) this.retained.push(record);
    for (const obs of [...this.observers]) try { obs(record); } catch { /* isolate */ }
  }
}

interface CachedApiSession {
  readonly history: ModelMessage[];
  bytes: number;
}

export class ApiHarnessDriver implements HarnessDriver {
  readonly id: string;
  readonly transport = 'http-sse' as const;
  readonly continuationKey = 'api';
  private readonly opts: ApiHarnessDriverOptions;
  private readonly maxCachedSessions: number;
  private readonly maxTotalCachedHistoryBytes: number;
  private readonly maxHistoryMessages: number;
  private readonly maxHistoryBytes: number;
  private readonly sessions = new Map<string, CachedApiSession>();
  private totalCachedHistoryBytes = 0;
  constructor(opts: ApiHarnessDriverOptions = {}) {
    this.id = opts.id ?? 'api';
    this.opts = opts;
    this.maxCachedSessions = sanitizeNonNegInt(opts.maxCachedSessions, DEFAULT_MAX_CACHED_SESSIONS);
    this.maxTotalCachedHistoryBytes = sanitizeNonNegInt(
      opts.maxTotalCachedHistoryBytes,
      DEFAULT_MAX_TOTAL_CACHED_HISTORY_BYTES,
    );
    this.maxHistoryMessages = sanitizeNonNegInt(opts.maxHistoryMessages, DEFAULT_MAX_HISTORY_MESSAGES);
    this.maxHistoryBytes = sanitizeNonNegInt(opts.maxHistoryBytes, DEFAULT_MAX_HISTORY_BYTES);
  }
  sessionCacheStats(): ApiSessionCacheStats {
    return {
      sessions: this.sessions.size,
      totalHistoryBytes: this.totalCachedHistoryBytes,
      maxCachedSessions: this.maxCachedSessions,
      maxTotalCachedHistoryBytes: this.maxTotalCachedHistoryBytes,
      maxHistoryMessages: this.maxHistoryMessages,
      maxHistoryBytes: this.maxHistoryBytes,
    };
  }
  deleteSession(sessionId: string): boolean {
    const existing = this.sessions.get(sessionId);
    if (!existing) return false;
    this.sessions.delete(sessionId);
    this.totalCachedHistoryBytes = Math.max(0, this.totalCachedHistoryBytes - existing.bytes);
    return true;
  }
  clearSessions(): void {
    this.sessions.clear();
    this.totalCachedHistoryBytes = 0;
  }
  dispose(): void {
    this.clearSessions();
  }
  matchesModel(model: string): boolean { return API_MODEL_PREFIX_RE.test(model.trim()); }
  normalizeModel(model: string): string { return normalizeApiHarnessModelName(model) ?? ''; }
  capabilities(_installation?: DriverInstallation): HarnessCapabilities { return API_HARNESS_CAPABILITIES; }
  async probe(env?: NodeJS.ProcessEnv): Promise<ApiDriverInstallation> {
    if (this.opts.provider) return { driverId: this.id, transport: this.transport, available: true, detail: `injected provider: ${this.opts.provider.kind}` };
    if (this.opts.createProvider) return { driverId: this.id, transport: this.transport, available: true, detail: 'configured provider factory' };
    const r = resolveApiProviderConfigFromEnv({
      model: this.opts.defaultModel, env: this.mergeEnv(env), providerConfig: this.opts.providerConfig,
      piAiRuntime: this.opts.piAiRuntime, retry: this.opts.retry, headers: this.opts.headers, contextWindow: this.opts.contextWindow,
    });
    const safeUrl = r.baseUrl ? redactSecrets(r.baseUrl) : undefined;
    return {
      driverId: this.id, transport: this.transport, available: r.hasCredentials, ...(safeUrl ? { endpointUrl: safeUrl } : {}),
      ...(!r.hasCredentials ? { missReason: 'endpoint_unreachable' as const } : {}),
      detail: r.hasCredentials ? `configured provider: ${r.kind}` : 'no API provider credentials configured',
    };
  }
  async open(options: ApiHarnessOpenOptions): Promise<ApiHarnessSessionSpi> {
    assertSupportedOpenOptions(this.id, API_HARNESS_CAPABILITIES, options);
    if (options.signal?.aborted) { const e = new Error('The operation was aborted'); e.name = 'AbortError'; throw e; }
    const rawModel = nonEmpty(options.model) ?? nonEmpty(this.opts.defaultModel) ?? 'api:default';
    const model = normalizeApiHarnessModelName(rawModel) ?? rawModel;
    // Runner already resolved the provider (including its pool and circuit
    // breaker). Never resolve credentials a second time for that leased turn.
    const { provider, upstreamModel, resolvedContextWindow } = options.transaction && options.provider
      ? { provider: options.provider, upstreamModel: model, resolvedContextWindow: defaultContextWindowForKind(options.provider.kind) }
      : await this.resolveProvider(options, rawModel, model);
    const requestedId = nonEmpty(options.sessionId), existingEntry = requestedId && !options.transaction ? this.sessions.get(requestedId) : undefined;
    const sessionId = requestedId ?? `api-${randomUUID()}`, initial = options.transaction ? undefined : options.initialMessages ?? this.opts.initialMessages;
    const history = existingEntry ? existingEntry.history : (initial ? initial.map((m) => ({ ...m })) : []);
    const sessionMaxHistoryMessages = sanitizeNonNegInt(options.maxHistoryMessages, this.maxHistoryMessages);
    const rawSessionMaxHistoryBytes = sanitizeNonNegInt(options.maxHistoryBytes, this.maxHistoryBytes);
    const cacheEnabled = this.maxCachedSessions > 0 && this.maxTotalCachedHistoryBytes > 0;
    const sessionMaxHistoryBytes = cacheEnabled ? Math.min(rawSessionMaxHistoryBytes, this.maxTotalCachedHistoryBytes) : rawSessionMaxHistoryBytes;
    const initialHistoryBytes = enforceBoundedHistory(history, { maxMessages: sessionMaxHistoryMessages, maxBytes: sessionMaxHistoryBytes });
    if (!options.transaction) this.touchSessionCache(sessionId, history, initialHistoryBytes);
    const baseSys = options.systemPrompt ?? this.opts.defaultSystemPrompt ?? '', appendSys = nonEmpty(options.appendSystemPrompt);
    return new ApiHarnessSessionSpi({
      transaction: options.transaction, driverId: this.id, sessionId, resumed: Boolean(existingEntry || (requestedId && history.length > 0)),
      provider, model, upstreamModel, systemPrompt: appendSys ? (baseSys ? `${baseSys}\n\n${appendSys}` : appendSys) : baseSys,
      effort: options.effort, maxTokens: options.maxTokens, permissionMode: options.permissionMode,
      sandboxMode: options.sandboxMode, interactionMode: options.interactionMode,
      contextWindow: options.contextWindow ?? resolvedContextWindow,
      maxSteps: options.maxSteps ?? this.opts.maxSteps ?? DEFAULT_MAX_STEPS,
      tools: options.tools ?? this.opts.tools ?? [], disallowedTools: options.disallowedTools,
      readOnlyTools: this.opts.readOnlyTools, isMutatingTool: this.opts.isMutatingTool,
      executeTool: options.executeTool ?? this.opts.executeTool, history,
      maxHistoryMessages: sessionMaxHistoryMessages, maxHistoryBytes: sessionMaxHistoryBytes,
      maxRetainedEntries: options.maxRetainedEntries ?? this.opts.maxRetainedEntries,
      maxRetainedBytes: options.maxRetainedBytes ?? this.opts.maxRetainedBytes,
      onHistoryUpdated: options.transaction ? undefined : (bytes) => this.updateCachedSessionBytes(sessionId, history, bytes),
    });
  }
  private async resolveProvider(options: ApiHarnessOpenOptions, rawModel: string, model: string) {
    const mergedEnv = this.mergeEnv(options.env);
    const pc = options.providerConfig ?? this.opts.providerConfig;
    const resolved = resolveApiProviderConfigFromEnv({
      model: rawModel, env: mergedEnv, providerConfig: pc,
      piAiRuntime: this.opts.piAiRuntime, retry: this.opts.retry, headers: this.opts.headers, contextWindow: this.opts.contextWindow,
    });
    const upstreamModel = resolved.upstreamModel ?? model;
    const hasInjectedProvider = Boolean(options.provider || this.opts.provider || this.opts.createProvider);
    if (!hasInjectedProvider && resolved.kind !== 'mock' && !resolved.hasCredentials) {
      throw new Error(
        redactSecrets(`No API provider credentials configured for ${resolved.kind} (model: ${rawModel})`),
      );
    }
    const provider = options.provider ?? this.opts.provider ?? (this.opts.createProvider
      ? await this.opts.createProvider({ model, upstreamModel, env: mergedEnv, resolved, openOptions: options })
      : createModelProvider(resolved.config));
    const explicitProviderKind = options.provider?.kind ?? this.opts.provider?.kind;
    const effectiveEnvForWindow = pc && pc.kind !== 'mock' && pc.env ? pc.env : mergedEnv;
    const resolvedContextWindow =
      parsePositiveInt(this.opts.contextWindow) ??
      (pc && pc.kind !== 'mock' ? parsePositiveInt(pc.contextWindow) : undefined) ??
      parsePositiveInt(effectiveEnvForWindow.LEAF_CONTEXT_WINDOW) ??
      (explicitProviderKind ? defaultContextWindowForKind(explicitProviderKind) : resolved.contextWindow);
    return { provider, upstreamModel, resolvedContextWindow };
  }
  private touchSessionCache(sessionId: string, history: ModelMessage[], bytes: number): void {
    if (this.maxCachedSessions <= 0 || this.maxTotalCachedHistoryBytes <= 0) return;
    const prev = this.sessions.get(sessionId);
    if (prev) {
      this.totalCachedHistoryBytes = Math.max(0, this.totalCachedHistoryBytes - prev.bytes);
      this.sessions.delete(sessionId);
    }
    const clampedBytes = Math.max(0, bytes);
    this.sessions.set(sessionId, { history, bytes: clampedBytes });
    this.totalCachedHistoryBytes += clampedBytes;
    while (
      this.sessions.size > this.maxCachedSessions ||
      (this.totalCachedHistoryBytes > this.maxTotalCachedHistoryBytes && this.sessions.size > 1)
    ) {
      const oldest = this.sessions.entries().next().value;
      if (oldest === undefined) break;
      const [oldestKey, oldestEntry] = oldest;
      this.sessions.delete(oldestKey);
      this.totalCachedHistoryBytes = Math.max(0, this.totalCachedHistoryBytes - oldestEntry.bytes);
    }
  }
  private updateCachedSessionBytes(sessionId: string, historyRef: ModelMessage[], bytes: number): void {
    if (this.maxCachedSessions <= 0 || this.maxTotalCachedHistoryBytes <= 0) return;
    const existing = this.sessions.get(sessionId);
    if (!existing || existing.history !== historyRef) return;
    this.touchSessionCache(sessionId, historyRef, bytes);
  }
  private mergeEnv(overrideEnv?: NodeJS.ProcessEnv | Readonly<Record<string, string>>): NodeJS.ProcessEnv {
    if (overrideEnv !== undefined) return this.opts.defaultEnv ? { ...this.opts.defaultEnv, ...overrideEnv } : { ...overrideEnv };
    return this.opts.defaultEnv ? { ...this.opts.defaultEnv } : { ...process.env };
  }
}

export async function createApiHarnessSession(
  options: ApiHarnessOpenOptions, driverOptions?: ApiHarnessDriverOptions, kernelOptions?: HarnessSessionKernelOptions,
): Promise<HarnessSessionKernel> {
  const driver = new ApiHarnessDriver(driverOptions);
  return createHarnessSession(await driver.open(options), { cwd: options.cwd, continuationKey: driver.continuationKey, ...kernelOptions });
}

// Thin ModelProvider adapter backed by `@earendil-works/pi-ai` (zero hand-written HTTP/SSE parser).
// Responsibilities:
//   1. Resolve `@earendil-works/pi-ai` (package import -> LEAF_PI_AI_PATH).
//   2. Pre-flight sanitize tool history (`sanitizeToolHistory`) & convert `ModelRequest` <-> `pi-ai` `Context`/`Model`.
//   3. Wrap calls with `classify.ts` `withRetry` + `ConcurrencyGate` (hard-locking HTTP 400 to 0 retries).
//   4. Provide `DeterministicMockProvider` (offline tests) & `estimateCostCents` (integer budget billing).

import { replayScope } from './assistant-replay.ts';
import { anchorClaudeHistory, isOpenRouterClaude } from './claude-cache.ts';
import { createProviderFetch } from './request-compression.ts';
import {
  createPinnedFetch,
  readProxyEnvConfig,
  shouldProxyUrl,
  type DnsPin,
} from '../../../platform/src/fetch-proxy.ts';
import { normalizeOpenAiBaseUrl } from '../../../platform/src/provider-url.ts';
import {
  checkResolvedDnsForSsrf,
  findBlockedProviderAddressReason,
  type DnsLookupAllFn,
} from '../../../platform/src/ssrf.ts';
import {
  isOfficialProviderBaseUrl,
  readProviderKeysFile,
} from '../provider-keys-resolver.ts';
import { type ConcurrencyGate, type RetryOptions, ProviderHttpError, extractRetryAfterMs, StreamTruncatedError, withRetry } from './classify.ts';
import {
  DEFAULT_AISTUDIO_CONTEXT_WINDOW,
  enforceContextWindow,
  KeyPoolModelProvider,
  ProviderKeyPool,
} from './key-pool.ts';
import {
  DEFAULT_THINKING_BUDGETS,
  resolveGoogleThinkingOption,
  resolveModelDefaultContextWindow,
  resolveOpenAiReasoningEffort,
  resolveOutputAndThinkingBudget,
  supportsOpenAiResponsesNoneEffort,
} from './model-capabilities.ts';
import {
  estimateCostCents,
  estimateCostDetail,
  estimateExactCostCents,
  isLoopbackBaseUrl,
  loadPiAi,
  loadPiProviderBaseUrl,
  probePiAiAvailable,
  resetPiAiLoaderCacheForTest,
  resolvePiAiEntrypoint,
  stripApiModelPrefix,
  usesGoogleThinkingLevel,
  type CostEstimateDetail,
  type EstimateCostOptions,
  type ModelPricing,
  type PiAiRuntime,
  type PiApiName,
  type PricingSource,
} from './pi-ai-loader.ts';
import {
  DEFAULT_CHUNK_IDLE_TIMEOUT_MS,
  DEFAULT_TTFT_TIMEOUT_MS,
  buildPiStreamResponse,
  buildPiUsage,
  failedResponsesUsage,
  isReasoningModel,
  parseOptionalBoolEnv,
  resolveEffort,
  resolveOpenAiMaxTokensField,
  resolveTimeoutMs,
  sanitizeGeminiPayloadContents,
  toPiMessages,
  trackStreamAttempts,
  type ActiveReasoningEffort,
  type CommonProviderOptions,
  type MockStepScript,
  type ModelProvider,
  type ModelProviderConfig,
  type ModelRequest,
  type ModelResponse,
  type ModelResponseTiming,
  type ModelUsage,
  type OpenAiCompatOptions,
  type PiStreamResultMessage,
} from './provider-adapter.ts';

export {
  estimateCostCents,
  estimateCostDetail,
  estimateExactCostCents,
  isLoopbackBaseUrl,
  loadPiAi,
  probePiAiAvailable,
  resetPiAiLoaderCacheForTest,
  resolvePiAiEntrypoint,
  stripApiModelPrefix,
  usesGoogleThinkingLevel,
  type CostEstimateDetail,
  type EstimateCostOptions,
  type ModelPricing,
  type PiAiRuntime,
  type PiApiName,
  type PricingSource,
};
export {
  DEFAULT_CHUNK_IDLE_TIMEOUT_MS,
  DEFAULT_TTFT_TIMEOUT_MS,
  sanitizeGeminiPayloadContents,
  type CommonProviderOptions,
  type MockStepScript,
  type ModelImageAttachment,
  type ModelMessage,
  type ModelProvider,
  type ModelProviderConfig,
  type ModelRequest,
  type ModelResponse,
  type ModelResponseTiming,
  type ModelUsage,
  type OpenAiCompatOptions,
  type ReasoningEffort,
  type StreamEvent,
} from './provider-adapter.ts';

const DEFAULT_CUSTOM_BASE_URL = 'http://127.0.0.1:4000/v1';
const PROVIDER_SSRF_DNS_TIMEOUT_MS = 3_000;
const PROVIDER_DNS_PIN_CACHE_TTL_MS = 5_000;

function isHttpsOfficialBaseUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || !isOfficialProviderBaseUrl(rawUrl)) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && (!parsed.port || parsed.port === '443');
  } catch {
    return false;
  }
}

function isLoopbackProxyEndpoint(rawProxyUrl: string | undefined): boolean {
  if (!rawProxyUrl) return false;
  try {
    const parsed = new URL(rawProxyUrl);
    const host = parsed.hostname
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .split('%')[0]!
      .replace(/\.+$/, '');
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1'
    ) {
      return true;
    }
    const v4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (v4) {
      return v4.slice(1).every((oct) => Number.parseInt(oct, 10) <= 255);
    }
    return /^(?:::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|(?:0+:){5}ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4})$/.test(host);
  } catch {
    return false;
  }
}

export class PiAiModelProvider implements ModelProvider {
  get localFree() { return isLoopbackBaseUrl(this.baseUrl); }
  readonly kind: 'openai' | 'anthropic' | 'gemini' | 'custom';
  private readonly api: PiApiName; private readonly apiKey: string; private readonly baseUrl?: string;
  private readonly headers: Record<string, string>; private readonly retry?: RetryOptions | false;
  private readonly gate?: ConcurrencyGate; private readonly env: NodeJS.ProcessEnv;
  private readonly pricing?: Record<string, ModelPricing>;
  private readonly compat?: OpenAiCompatOptions;
  private readonly background?: boolean;
  private readonly explicitContextWindow?: number;
  private readonly ttftTimeoutMs: number; private readonly hasExplicitTtftTimeout: boolean; private readonly chunkIdleTimeoutMs: number;
  private readonly providerFetch?: typeof fetch;
  private readonly piAiRuntime?: PiAiRuntime;
  private readonly lookupImpl?: DnsLookupAllFn;
  private readonly fetchImpl?: typeof fetch;
  private readonly nowImpl: () => number;
  private cachedDnsPin?: { readonly host: string; readonly pin: DnsPin; readonly expiresAt: number };

  constructor(opts: { kind: 'openai' | 'anthropic' | 'gemini' | 'custom'; api: PiApiName; apiKey: string; baseUrl?: string; background?: boolean; openaiBackground?: boolean; headers?: Record<string, string>; lookupImpl?: DnsLookupAllFn; fetchImpl?: typeof fetch; nowImpl?: () => number } & CommonProviderOptions) {
    this.kind = opts.kind; this.apiKey = opts.apiKey;
    const trimmed = opts.baseUrl?.trim().replace(/\/+$/, '') || (opts.kind === 'custom' ? DEFAULT_CUSTOM_BASE_URL : undefined);
    // Match the gateway probe after resolving any per-key base URL override.
    this.api = opts.kind === 'gemini' && trimmed && /\/v1(?:alpha|beta)?\/openai$/i.test(trimmed)
      ? 'openai-completions'
      : opts.api;
    if (trimmed) {
      this.baseUrl = this.api === 'anthropic-messages' ? trimmed.replace(/\/v1$/i, '')
        : this.api === 'google-generative-ai' ? trimmed
        : normalizeOpenAiBaseUrl(trimmed);
    }
    this.headers = opts.headers ?? {}; this.retry = opts.retry; this.gate = opts.gate;
    this.env = opts.env ?? process.env; this.pricing = opts.pricing; this.compat = opts.compat;
    this.background = opts.background ?? opts.openaiBackground;
    this.piAiRuntime = opts.piAiRuntime;
    this.lookupImpl = opts.lookupImpl;
    this.fetchImpl = opts.fetchImpl;
    this.nowImpl = opts.nowImpl ?? Date.now;
    if (this.api === 'anthropic-messages' || this.api === 'google-generative-ai') {
      this.providerFetch = createProviderFetch(this.api);
    }
    const explicitWin = resolveTimeoutMs(opts.contextWindow, this.env.LEAF_CONTEXT_WINDOW, 0);
    this.explicitContextWindow = explicitWin > 0 ? explicitWin : undefined;
    const rawTtftEnv = this.env.LEAF_LLM_TTFT_TIMEOUT_MS?.trim();
    this.hasExplicitTtftTimeout =
      (typeof opts.ttftTimeoutMs === 'number' && Number.isFinite(opts.ttftTimeoutMs)) ||
      (Boolean(rawTtftEnv) && Number.isFinite(Number(rawTtftEnv)));
    this.ttftTimeoutMs = resolveTimeoutMs(opts.ttftTimeoutMs, this.env.LEAF_LLM_TTFT_TIMEOUT_MS, DEFAULT_TTFT_TIMEOUT_MS);
    this.chunkIdleTimeoutMs = resolveTimeoutMs(opts.chunkIdleTimeoutMs, this.env.LEAF_LLM_CHUNK_IDLE_TIMEOUT_MS, DEFAULT_CHUNK_IDLE_TIMEOUT_MS);
  }

  /** Runner only. The child receives just the protocol, model limits and a short-lived local token. */
  controlledEndpoint(model: string) {
    const baseUrl = this.baseUrl;
    const providerId = this.api === 'anthropic-messages' ? 'anthropic' : this.api === 'google-generative-ai' ? 'google' : 'openai';
    const contextWindow = this.explicitContextWindow ?? resolveModelDefaultContextWindow(this.kind, model, {
      baseUrl, defaultAiStudioWindow: DEFAULT_AISTUDIO_CONTEXT_WINDOW,
    });
    const { maxTokens } = resolveOutputAndThinkingBudget({
      api: this.api, modelId: model, envMaxOutputTokens: this.env.LEAF_MAX_OUTPUT_TOKENS, contextWindow,
    });
    const reasoning = this.compat?.supportsReasoningEffort ?? isReasoningModel(this.api, model);
    return {
      resolveUrl: async () => baseUrl ?? loadPiProviderBaseUrl(providerId, this.env),
      apiKey: this.apiKey, headers: this.headers,
      model: {
        id: model, name: model, api: this.api, reasoning, contextWindow, maxTokens, input: ['text', 'image'],
        ...(this.api === 'openai-completions' ? { compat: {
          supportsUsageInStreaming: this.compat?.supportsUsageInStreaming ?? true,
          supportsReasoningEffort: reasoning,
          maxTokensField: resolveOpenAiMaxTokensField(model, this.compat, this.env),
        } } : {}),
      },
      resolveFetch: (url: string) => this.resolveCustomEndpointFetch(url),
      usage: (usage: PiStreamResultMessage['usage']) => buildPiUsage({
        kind: this.kind, reqModel: model, msg: { usage }, env: this.env, pricing: this.pricing, baseUrl,
      }),
    };
  }

  private async resolveCustomEndpointFetch(
    effectiveBaseUrl: string,
  ): Promise<{ readonly fetchFn?: typeof fetch; readonly disposable?: AsyncDisposable }> {
    if (!effectiveBaseUrl || isHttpsOfficialBaseUrl(effectiveBaseUrl)) {
      if (this.fetchImpl) {
        return { fetchFn: this.fetchImpl };
      }
      return { fetchFn: this.providerFetch };
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(effectiveBaseUrl);
    } catch {
      throw new ProviderHttpError({
        provider: this.kind,
        status: 400,
        body: `Invalid custom provider baseUrl "${effectiveBaseUrl}"`,
      });
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new ProviderHttpError({
        provider: this.kind,
        status: 400,
        body: `Forbidden custom provider protocol "${parsedUrl.protocol}" (only http/https allowed)`,
      });
    }
    const host = parsedUrl.hostname.toLowerCase();
    const staticBlockedReason = findBlockedProviderAddressReason(host);
    if (staticBlockedReason) {
      throw new ProviderHttpError({
        provider: this.kind,
        status: 400,
        body: `SSRF protection blocked provider baseUrl host "${host}": ${staticBlockedReason}`,
      });
    }

    // Resolve the ambient fetch for every request. Tests and runtime proxy setup can
    // replace globalThis.fetch after this module is imported, so a module-level
    // snapshot would make DNS pinning depend on import order.
    const baseFetch = this.fetchImpl ?? globalThis.fetch;
    const isProxied = shouldProxyUrl(parsedUrl, this.env);
    let skipLiveDns = false;
    if (isProxied) {
      const proxyCfg = readProxyEnvConfig(this.env);
      const effectiveProxy =
        parsedUrl.protocol === 'https:'
          ? (proxyCfg.httpsProxy ?? proxyCfg.httpProxy)
          : proxyCfg.httpProxy;
      if (!isLoopbackProxyEndpoint(effectiveProxy)) {
        skipLiveDns = true;
      }
    }

    const shouldRunDns =
      !skipLiveDns &&
      (Boolean(this.lookupImpl) ||
        (!this.piAiRuntime && !this.fetchImpl && baseFetch === globalThis.fetch));

    let pin: DnsPin | undefined;
    if (shouldRunDns) {
      const now = this.nowImpl();
      if (
        !isProxied &&
        this.cachedDnsPin &&
        this.cachedDnsPin.host === host &&
        this.cachedDnsPin.expiresAt > now
      ) {
        pin = this.cachedDnsPin.pin;
      } else {
        const dnsCheck = await checkResolvedDnsForSsrf(
          host,
          Date.now() + PROVIDER_SSRF_DNS_TIMEOUT_MS,
          this.lookupImpl,
          findBlockedProviderAddressReason,
        );
        if (dnsCheck.status === 'blocked') {
          this.cachedDnsPin = undefined;
          throw new ProviderHttpError({
            provider: this.kind,
            status: 400,
            body: `SSRF protection blocked resolved address for "${host}": ${dnsCheck.reason}`,
          });
        }
        if (dnsCheck.status === 'timeout') {
          throw new Error(`${this.kind} DNS SSRF preflight timed out for "${host}"`);
        }
        if (dnsCheck.status === 'error') {
          throw new Error(`${this.kind} DNS SSRF preflight failed for "${host}": ${dnsCheck.reason}`);
        }
        if (!isProxied && dnsCheck.pin) {
          pin = dnsCheck.pin;
          this.cachedDnsPin = {
            host,
            pin: dnsCheck.pin,
            expiresAt: this.nowImpl() + PROVIDER_DNS_PIN_CACHE_TTL_MS,
          };
        }
      }
    }

    const pinned = await createPinnedFetch(pin, baseFetch, { env: this.env });
    const fetchFn: typeof fetch = (input, init) =>
      pinned.fetchFn(input, { ...init, redirect: init?.redirect ?? 'error' });
    return { fetchFn, disposable: pinned };
  }

  async generate(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    const stream = this.retry === false ? undefined : trackStreamAttempts(req);
    const exec = () => this.generateOnce(stream?.request ?? req, signal);
    const guarded = this.gate ? () => this.gate!.run(exec, signal) : exec;
    if (this.retry === false) return guarded();
    const userOnRetry = this.retry?.onRetry;
    return withRetry(guarded, {
      provider: this.kind, ...(this.retry ?? {}), signal,
      onRetry: (info) => {
        stream?.reset();
        if (this.gate && info.classified.kind === 'throttle' && info.classified.retryAfterMs !== undefined) this.gate.cooldown(info.classified.retryAfterMs);
        userOnRetry?.(info);
      },
    });
  }

  private async generateOnce(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    const reqModel = stripApiModelPrefix(req.model, this.kind);
    const lowerReqModel = reqModel.trim().toLowerCase();
    if (!lowerReqModel || lowerReqModel === 'mock' || lowerReqModel.startsWith('mock/')) {
      throw new Error(
        `No upstream model name configured for provider "${this.kind}" (refusing to send placeholder model "${reqModel || '(empty)'}")`,
      );
    }
    const effectiveContextWindow =
      this.explicitContextWindow ??
      resolveModelDefaultContextWindow(this.kind, reqModel, {
        baseUrl: this.baseUrl,
        defaultAiStudioWindow: DEFAULT_AISTUDIO_CONTEXT_WINDOW,
      });
    const estimatedInputTokens = enforceContextWindow(
      reqModel === req.model ? req : { ...req, model: reqModel },
      effectiveContextWindow,
      this.kind,
    );
    const loaderEnv =
      'LEAF_PI_AI_PATH' in this.env || !process.env.LEAF_PI_AI_PATH
        ? this.env
        : { ...this.env, LEAF_PI_AI_PATH: process.env.LEAF_PI_AI_PATH };
    const runtime = this.piAiRuntime ?? (await loadPiAi(loaderEnv));
    const apiMod = await runtime.loadApi(this.api);
    const defaultProvider = this.api === 'anthropic-messages' ? 'anthropic' : this.api === 'google-generative-ai' ? 'google' : 'openai';
    const baseUrl = this.baseUrl ?? await loadPiProviderBaseUrl(defaultProvider, loaderEnv);
    const routerClaude = this.api === 'openai-completions' && isOpenRouterClaude(baseUrl, reqModel);
    const providerId = routerClaude ? 'openrouter' : defaultProvider;
    const scope = replayScope(this.api, reqModel, baseUrl);
    const modelSupportsReasoning = isReasoningModel(this.api, reqModel);
    const canSendReasoning =
      this.api === 'openai-completions' && this.compat?.supportsReasoningEffort !== undefined
        ? this.compat.supportsReasoningEffort
        : modelSupportsReasoning;
    const requestedEffort = resolveEffort(req, this.env, this.kind, {
      api: this.api,
      modelId: reqModel,
      baseUrl: this.baseUrl,
    });
    const effort: ActiveReasoningEffort | null = canSendReasoning ? requestedEffort : null;
    const googleUsesLevel = this.api === 'google-generative-ai' && usesGoogleThinkingLevel(reqModel);
    // Anthropic Messages API rejects thinking + forced tool_choice ({ type: 'any' }) with HTTP 400.
    const anthropicThinkingDisallowed = this.api === 'anthropic-messages' && req.toolChoice === 'required';
    const rawThinkingBudget =
      ((this.api === 'anthropic-messages' && modelSupportsReasoning && !anthropicThinkingDisallowed) ||
        (this.api === 'google-generative-ai' && modelSupportsReasoning && !googleUsesLevel)) &&
      effort
        ? DEFAULT_THINKING_BUDGETS[effort]
        : undefined;
    const clampedRawThinkingBudget =
      rawThinkingBudget !== undefined &&
      this.api === 'google-generative-ai' &&
      !googleUsesLevel &&
      /gemini-2\.5-flash/i.test(reqModel)
        ? Math.min(rawThinkingBudget, 24576)
        : rawThinkingBudget;
    const { maxTokens, thinkingBudget } = resolveOutputAndThinkingBudget({
      api: this.api,
      modelId: reqModel,
      requestedMaxTokens: req.maxTokens,
      envMaxOutputTokens: this.env.LEAF_MAX_OUTPUT_TOKENS,
      rawThinkingBudget: clampedRawThinkingBudget,
      contextWindow: effectiveContextWindow,
      estimatedInputTokens,
    });
    const openAiCompat =
      this.api === 'openai-completions'
        ? {
            supportsUsageInStreaming: this.compat?.supportsUsageInStreaming ?? true,
            supportsReasoningEffort: this.compat?.supportsReasoningEffort ?? (modelSupportsReasoning && effort !== null),
            maxTokensField: resolveOpenAiMaxTokensField(reqModel, this.compat, this.env),
          }
        : undefined;
    const explicitRawEffort = (req.reasoningEffort ?? this.env.LEAF_REASONING_EFFORT)?.trim().toLowerCase();
    const explicitDisableEffort = explicitRawEffort === 'none' || explicitRawEffort === 'off';
    const omitResponsesReasoningWhenOff =
      this.api === 'openai-responses' &&
      effort === null &&
      (!explicitDisableEffort || !supportsOpenAiResponsesNoneEffort(reqModel));
    const model: Record<string, unknown> = {
      id: reqModel, name: reqModel, api: this.api, provider: providerId,
      // pi-ai checks model.baseUrl for provider features before the HTTP client runs.
      baseUrl,
      reasoning: canSendReasoning, input: ['text', 'image'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: effectiveContextWindow, maxTokens,
      ...(Object.keys(this.headers).length > 0 ? { headers: this.headers } : {}),
      ...(openAiCompat ? { compat: openAiCompat } : {}),
      ...(omitResponsesReasoningWhenOff ? { thinkingLevelMap: { off: null } } : {}),
    };
    const messages = await toPiMessages(req.messages, this.api, providerId, reqModel, this.env, signal, scope);
    const transientCount = req.messages.length - 1 - req.messages.findLastIndex(m => !m.transient);
    const hasApiWorld = req.messages.some(m => m.apiWorld !== undefined);
    const needsClaudeHistory = routerClaude || (this.api === 'anthropic-messages' &&
      (transientCount > 0 || hasApiWorld || messages.some(m => m.role === 'toolResult')));
    const ctx = runtime.normalizeContext({
      systemPrompt: req.system,
      messages,
      tools: (req.tools ?? []).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
    });
    const pricingOptions = { kind: this.kind, reqModel, pricing: this.pricing, env: this.env, baseUrl: this.baseUrl };
    let latest: PiStreamResultMessage | undefined;
    let failedUsage: PiStreamResultMessage['usage'];
    let checkpoint: Promise<void> | undefined;
    const checkpointFailure = async () => {
      if (!req.onFailedAttemptUsage) return;
      const msg = failedUsage ? { usage: failedUsage } : latest;
      if (!msg) return;
      const usage = buildPiUsage({ ...pricingOptions, msg });
      if (usage.inputTokens || usage.outputTokens || usage.rawCostCents) await req.onFailedAttemptUsage(usage);
    };
    // A late SDK abort must join the watchdog's checkpoint, never allocate a second ID.
    const sealUsage = () => checkpoint ??= checkpointFailure();
    req.beforeAttempt?.(sealUsage);
    const streamAbort = new AbortController();
    const onCallerAbort = () => streamAbort.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) streamAbort.abort(signal.reason);
      else signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutReason: 'stream_ttft_timeout' | 'stream_idle_timeout' | null = null;
    const clearWatchdog = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };
    const armWatchdog = (ms: number, reason: 'stream_ttft_timeout' | 'stream_idle_timeout') => {
      clearWatchdog();
      if (ms > 0) {
        idleTimer = setTimeout(() => {
          timeoutReason = reason;
          streamAbort.abort(new StreamTruncatedError(this.kind, reason));
        }, ms);
      }
    };

    let responseRetryAfterMs: number | undefined;
    const requestDispatchedAtMs = Date.now();
    let firstEventAtMs: number | null = null;
    let pinnedDisposable: AsyncDisposable | undefined;
    try {
      const endpointFetch = await this.resolveCustomEndpointFetch(String(model.baseUrl ?? ''));
      pinnedDisposable = endpointFetch.disposable;
      const effectiveFetch = endpointFetch.fetchFn;
      const needsGoogleCachedContent = this.api === 'google-generative-ai' && Boolean(req.cachedContent);
      const resolvedBackground =
        req.background ?? this.background ?? parseOptionalBoolEnv(this.env.LEAF_OPENAI_RESPONSES_BACKGROUND) ?? false;
      const needsResponsesBackground = this.api === 'openai-responses' && resolvedBackground === true;
      const needsToolChoice = req.toolChoice !== undefined && (req.tools?.length ?? 0) > 0;
      const effectiveTtftTimeoutMs =
        needsResponsesBackground && !this.hasExplicitTtftTimeout ? 0 : this.ttftTimeoutMs;
      armWatchdog(effectiveTtftTimeoutMs, 'stream_ttft_timeout');
      const onPayload =
        needsClaudeHistory || needsResponsesBackground || needsGoogleCachedContent || needsToolChoice || req.onPayload || this.api === 'google-generative-ai'
          ? async (payload: Record<string, unknown>, payloadModel: Record<string, unknown>) => {
              let nextPayload = payload;
              if (needsClaudeHistory) anchorClaudeHistory(nextPayload, routerClaude, transientCount);
              if (this.api === 'google-generative-ai' && nextPayload && Array.isArray((nextPayload as any).contents)) {
                sanitizeGeminiPayloadContents((nextPayload as any).contents);
              }
              if (needsGoogleCachedContent && nextPayload && typeof nextPayload === 'object') {
                const existingConfig =
                  nextPayload.config && typeof nextPayload.config === 'object'
                    ? (nextPayload.config as Record<string, unknown>)
                    : {};
                nextPayload = {
                  ...nextPayload,
                  config: { ...existingConfig, cachedContent: req.cachedContent },
                };
              }
              if (needsToolChoice && req.toolChoice && nextPayload && typeof nextPayload === 'object') {
                if (this.api === 'anthropic-messages') {
                  nextPayload = {
                    ...nextPayload,
                    tool_choice: { type: req.toolChoice === 'required' ? 'any' : req.toolChoice },
                  };
                } else if (this.api === 'openai-completions' || this.api === 'openai-responses') {
                  nextPayload = {
                    ...nextPayload,
                    tool_choice: req.toolChoice,
                  };
                } else if (this.api === 'google-generative-ai') {
                  const existingConfig =
                    nextPayload.config && typeof nextPayload.config === 'object'
                      ? (nextPayload.config as Record<string, unknown>)
                      : {};
                  const existingToolConfig =
                    existingConfig.toolConfig && typeof existingConfig.toolConfig === 'object'
                      ? (existingConfig.toolConfig as Record<string, unknown>)
                      : {};
                  const existingFcc =
                    existingToolConfig.functionCallingConfig && typeof existingToolConfig.functionCallingConfig === 'object'
                      ? (existingToolConfig.functionCallingConfig as Record<string, unknown>)
                      : {};
                  const googleMode = req.toolChoice === 'required' ? 'ANY' : req.toolChoice === 'none' ? 'NONE' : 'AUTO';
                  nextPayload = {
                    ...nextPayload,
                    config: {
                      ...existingConfig,
                      toolConfig: {
                        ...existingToolConfig,
                        functionCallingConfig: { ...existingFcc, mode: googleMode },
                      },
                    },
                  };
                }
              }
              if (needsResponsesBackground && nextPayload && typeof nextPayload === 'object') {
                nextPayload = {
                  ...nextPayload,
                  ...(nextPayload.store === false ? { store: true } : {}),
                  background: true,
                };
              }
              if (req.onPayload) {
                const userNext = await req.onPayload(nextPayload, payloadModel);
                if (userNext !== undefined) return userNext;
              }
              return needsResponsesBackground || needsGoogleCachedContent || needsToolChoice ? nextPayload : undefined;
            }
          : undefined;
      const stream = apiMod.stream(model, ctx, {
        apiKey: this.apiKey, signal: streamAbort.signal, maxTokens,
        env: this.env,
        ...(effectiveFetch ? { fetch: effectiveFetch } : {}),
        ...(this.api === 'openai-responses' && req.onFailedAttemptUsage ? {
          onProviderStreamEvent: (event: unknown) => { failedUsage ??= failedResponsesUsage(event); },
        } : {}),
        // pi-ai exposes HTTP error headers here even when stream diagnostics omit them.
        onResponse: ({ status, headers }: { status: number; headers: Record<string, string> }) => {
          responseRetryAfterMs = status >= 400 ? extractRetryAfterMs(headers) : undefined;
        },
        ...(req.sessionId ? { sessionId: req.sessionId } : {}),
        ...(onPayload ? { onPayload } : {}),
        ...(Object.keys(this.headers).length > 0 ? { headers: this.headers } : {}),
        ...(this.api === 'anthropic-messages' && modelSupportsReasoning
          ? thinkingBudget && !anthropicThinkingDisallowed
            ? { thinkingEnabled: true, thinkingBudgetTokens: thinkingBudget, thinkingDisplay: 'summarized' }
            : { thinkingEnabled: false }
          : {}),
        ...(this.api === 'google-generative-ai'
          ? resolveGoogleThinkingOption(reqModel, effort, thinkingBudget)
          : {}),
        ...((this.api === 'openai-completions' || this.api === 'openai-responses') && effort
          ? { reasoningEffort: resolveOpenAiReasoningEffort(reqModel, effort) }
          : {}),
      });
      for await (const ev of stream) {
        // pi-ai partials are cumulative snapshots of one attempt, never deltas.
        const snapshot = (ev.partial ?? ev.error ?? ev.message) as PiStreamResultMessage | undefined;
        if (snapshot?.usage) latest = snapshot;
        if (ev.type !== 'start') {
          armWatchdog(this.chunkIdleTimeoutMs, 'stream_idle_timeout');
        }
        if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
          if (firstEventAtMs === null) firstEventAtMs = Date.now();
          req.onEvent?.({ type: 'text_delta', text: ev.delta });
        } else if (ev.type === 'thinking_delta' && typeof ev.delta === 'string') {
          if (firstEventAtMs === null) firstEventAtMs = Date.now();
          req.onEvent?.({ type: 'thinking_delta', text: ev.delta });
        } else if (ev.type === 'toolcall_delta' && typeof ev.delta === 'string') {
          if (firstEventAtMs === null) firstEventAtMs = Date.now();
          const blk = (ev.partial as { content?: Array<{ id?: string; name?: string }> } | undefined)?.content?.[Number(ev.contentIndex ?? 0)];
          req.onEvent?.({ type: 'tool_call_delta', callId: blk?.id ?? '', tool: blk?.name, argsDelta: ev.delta });
        }
      }
      clearWatchdog();
      const msg = await stream.result() as PiStreamResultMessage;
      if (msg.usage) latest = msg;
      if (timeoutReason !== null && !signal?.aborted) throw streamAbort.signal.reason;
      return buildPiStreamResponse({
        ...pricingOptions, req, msg, scope, responseRetryAfterMs, signal, requestDispatchedAtMs, firstEventAtMs,
      });
    } catch (err) {
      clearWatchdog();
      await sealUsage();
      if (timeoutReason !== null && !signal?.aborted) throw streamAbort.signal.reason;
      throw err;
    } finally {
      clearWatchdog();
      signal?.removeEventListener('abort', onCallerAbort);
      if (pinnedDisposable) {
        try {
          await pinnedDisposable[Symbol.asyncDispose]();
        } catch {
          // Ignore pinned socket teardown errors
        }
      }
    }
  }
}

export class DeterministicMockProvider implements ModelProvider {
  readonly kind = 'mock' as const;
  private idx = 0;
  private readonly steps: MockStepScript[]; private readonly stepDelayMs: number; private readonly defaultCostCents: number;
  constructor(cfg: { steps: MockStepScript[]; stepDelayMs?: number; defaultCostCents?: number }) {
    this.steps = cfg.steps; this.stepDelayMs = cfg.stepDelayMs ?? 0; this.defaultCostCents = cfg.defaultCostCents ?? 1;
  }
  async generate(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse> {
    if (signal?.aborted) { const e = new Error('The operation was aborted'); e.name = 'AbortError'; throw e; }
    const requestDispatchedAtMs = Date.now();
    if (this.stepDelayMs > 0) await new Promise((r) => setTimeout(r, this.stepDelayMs));
    const s = this.steps[Math.min(this.idx++, Math.max(0, this.steps.length - 1))] ?? { text: 'ok' };
    if (s.throwError) throw new Error(s.throwError);
    const toolCalls = s.toolCalls ?? [];
    const usage: ModelUsage = {
      inputTokens: s.usage?.inputTokens ?? Math.max(10, Math.ceil(req.system.length / 4)),
      outputTokens: s.usage?.outputTokens ?? Math.max(5, Math.ceil((s.text.length + JSON.stringify(toolCalls).length) / 4)),
      ...(s.usage?.cacheReadTokens !== undefined ? { cacheReadTokens: s.usage.cacheReadTokens } : {}),
      ...(s.usage?.cacheWriteTokens !== undefined ? { cacheWriteTokens: s.usage.cacheWriteTokens } : {}),
      costCents: s.costCents ?? s.usage?.costCents ?? this.defaultCostCents,
    };
    const stopReason = s.stopReason ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop');
    let firstEventAtMs: number | null = null;
    const markFirst = () => { if (firstEventAtMs === null) firstEventAtMs = Date.now(); };
    if (s.thinking) { markFirst(); req.onEvent?.({ type: 'thinking_delta', text: s.thinking }); }
    if (s.text) { markFirst(); req.onEvent?.({ type: 'text_delta', text: s.text }); }
    for (const tc of toolCalls) {
      markFirst();
      req.onEvent?.({ type: 'tool_call_delta', callId: tc.callId, tool: tc.tool, argsDelta: JSON.stringify(tc.args ?? {}) });
    }
    const responseDoneAtMs = Date.now();
    const timing: ModelResponseTiming = {
      requestDispatchedAtMs,
      firstEventAtMs,
      llmTtftMs: firstEventAtMs !== null ? Math.max(0, firstEventAtMs - requestDispatchedAtMs) : null,
      durationMs: Math.max(0, responseDoneAtMs - requestDispatchedAtMs),
    };
    req.onEvent?.({ type: 'usage', usage });
    req.onEvent?.({ type: 'done', stopReason });
    return { text: s.text, ...(s.thinking ? { thinking: s.thinking } : {}), toolCalls, usage, stopReason, timing };
  }
}

export function createModelProvider(config: ModelProviderConfig): ModelProvider {
  if (config.kind === 'mock') return new DeterministicMockProvider(config);
  const env = config.env ?? process.env;
  const resolvedKind: 'openai' | 'anthropic' | 'gemini' | 'custom' =
    config.kind === 'openai-compatible' ? 'custom' : config.kind;
  const customApiMode =
    resolvedKind === 'custom'
      ? (config as { apiMode?: 'chat' | 'responses' | 'anthropic' }).apiMode ??
        (env.LEAF_CUSTOM_GATEWAY_API_MODE as 'chat' | 'responses' | 'anthropic' | undefined) ??
        'chat'
      : undefined;
  const api: PiApiName =
    resolvedKind === 'openai'
      ? (config as { apiMode?: 'chat' | 'responses' }).apiMode === 'responses' ? 'openai-responses' : 'openai-completions'
      : resolvedKind === 'anthropic'
        ? 'anthropic-messages'
        : resolvedKind === 'gemini'
          ? 'google-generative-ai'
          : customApiMode === 'anthropic'
            ? 'anthropic-messages'
            : customApiMode === 'responses'
              ? 'openai-responses'
              : 'openai-completions';
  const defaultBaseUrl =
    resolvedKind === 'openai' ? (config.baseUrl ?? env.OPENAI_BASE_URL)
      : resolvedKind === 'anthropic' ? (config.baseUrl ?? env.ANTHROPIC_BASE_URL)
        : resolvedKind === 'gemini' ? (config.baseUrl ?? env.GEMINI_BASE_URL)
          : (config.baseUrl ?? env.LEAF_CUSTOM_GATEWAY_BASE_URL ?? env.OPENAI_BASE_URL ?? DEFAULT_CUSTOM_BASE_URL);
  const defaultApiKey =
    resolvedKind === 'openai' ? (config.apiKey ?? env.OPENAI_API_KEY ?? '')
      : resolvedKind === 'anthropic' ? (config.apiKey ?? env.ANTHROPIC_API_KEY ?? '')
        : resolvedKind === 'gemini' ? (config.apiKey ?? env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY ?? '')
          : (config.apiKey ?? env.LEAF_CUSTOM_GATEWAY_API_KEY ?? env.OPENAI_API_KEY ?? '');

  const providerKeysEnvVar = `LEAF_${resolvedKind.toUpperCase()}_KEYS`;
  let pool = config.keyPool;
  if (!pool && config.keyPoolConfig) {
    pool = new ProviderKeyPool({
      provider: config.keyPoolConfig.provider ?? resolvedKind,
      env,
      contextWindow: config.contextWindow,
      ...config.keyPoolConfig,
    });
  } else if (
    !pool &&
    !config.apiKey &&
    (env.LEAF_PROVIDER_KEYS_FILE?.trim() || env[providerKeysEnvVar]?.trim())
  ) {
    const rawKeysFile = env.LEAF_PROVIDER_KEYS_FILE?.trim();
    if (rawKeysFile) {
      const parsedFile = readProviderKeysFile(rawKeysFile, env);
      const entry = parsedFile.byKind.get(resolvedKind);
      if (entry?.hasCreds && !entry.hasRejectedEnvSlot) {
        const autoPool = new ProviderKeyPool({
          provider: resolvedKind,
          env,
          contextWindow: config.contextWindow,
        });
        if (autoPool.snapshot().totalSlots > 0) pool = autoPool;
      } else if (entry?.validSlots && entry.validSlots.length > 0) {
        const { LEAF_PROVIDER_KEYS_FILE: _ignored, ...poolEnv } = env;
        const autoPool = new ProviderKeyPool({
          provider: resolvedKind,
          env: poolEnv,
          slots: [...entry.validSlots],
          contextWindow: config.contextWindow,
        });
        if (autoPool.snapshot().totalSlots > 0) pool = autoPool;
      } else if (env[providerKeysEnvVar]?.trim()) {
        const { LEAF_PROVIDER_KEYS_FILE: _ignored, ...poolEnv } = env;
        const autoPool = new ProviderKeyPool({
          provider: resolvedKind,
          env: poolEnv,
          contextWindow: config.contextWindow,
        });
        if (autoPool.snapshot().totalSlots > 0) pool = autoPool;
      }
    } else {
      const autoPool = new ProviderKeyPool({
        provider: resolvedKind,
        env,
        contextWindow: config.contextWindow,
      });
      if (autoPool.snapshot().totalSlots > 0) pool = autoPool;
    }
  }

  if (pool) {
    return new KeyPoolModelProvider({
      defaultBaseUrl,
      baseProvider: new PiAiModelProvider({ ...config, kind: resolvedKind, api, apiKey: '', baseUrl: defaultBaseUrl }),
      kind: resolvedKind,
      pool,
      createSlotProvider: (slot, contextWindow, singleSlot) => {
        return new PiAiModelProvider({
          ...config,
          kind: resolvedKind,
          api,
          apiKey: slot.apiKey,
          baseUrl: slot.baseUrl ?? defaultBaseUrl,
          headers: { ...(config.headers ?? {}), ...(slot.headers ?? {}) },
          contextWindow,
          retry: singleSlot ? config.retry : false,
        });
      },
    });
  }

  return new PiAiModelProvider({ ...config, kind: resolvedKind, api, apiKey: defaultApiKey, baseUrl: defaultBaseUrl });
}

export function createDefaultMockProvider(opts: {
  actorId: string;
  mockSteps?: number;
  actualCents?: number;
  stepDelayMs?: number;
  simulateLlmErrorAtStep?: number;
}): ModelProvider {
  const totalSteps = Math.max(1, opts.mockSteps ?? 3);
  const actualCents = opts.actualCents ?? 15;
  const scripts: MockStepScript[] = [];
  for (let step = 1; step <= totalSteps; step += 1) {
    const isFinal = step === totalSteps;
    scripts.push({
      text: isFinal ? `final reply for ${opts.actorId} (${totalSteps} steps)` : `step ${step}: running tool`,
      toolCalls: isFinal ? [] : [{ callId: `call_${step}`, tool: 'bash', args: { command: `echo step-${step}` } }],
      costCents: actualCents,
      throwError: opts.simulateLlmErrorAtStep === step ? `simulated LLM error at step ${step}` : undefined,
    });
  }
  return createModelProvider({ kind: 'mock', steps: scripts, stepDelayMs: opts.stepDelayMs ?? 0, defaultCostCents: actualCents });
}

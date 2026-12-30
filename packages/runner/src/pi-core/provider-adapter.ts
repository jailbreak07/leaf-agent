// Shared ModelProvider types, message/image converters, Gemini payload sanitization,
// reasoning/compat option resolvers, and pi-ai stream response parsing helpers.

import { captureAssistantReplay, piAssistantBlocks, type AssistantReplay } from './assistant-replay.ts';
import type { ApiMemoryState } from '../api-memory.ts';
import type { ApiWorldState } from '../api-world.ts';
import type { ToolCallSpec } from './calls.ts';
import { type ConcurrencyGate, ProviderHttpError, type RetryOptions } from './classify.ts';
import type { ToolChoiceMode, ToolDeclaration } from './freeze.ts';
import { sanitizeToolHistory } from './history-sanitizer.ts';
import type { KeyPoolOptions, ProviderKeyPool } from './key-pool.ts';
import { MAX_UPLOADED_IMAGE_BYTES } from '../../../platform/src/model-image.ts';
import {
  MAX_MODEL_IMAGE_BASE64_BYTES,
  normalizeUploadImage,
  renderScreenImage,
  type ScreenImageProfile,
} from '../../../platform/src/screen-image.ts';
import { MAX_LOCAL_IMAGE_BYTES, readLocalImageBytesSafely } from './local-image-reader.ts';
import {
  isReasoningModel,
  type ActiveReasoningEffort,
  type ReasoningEffort,
} from './model-capabilities.ts';
import {
  estimateCostDetail,
  isLoopbackBaseUrl,
  stripApiModelPrefix,
  type ModelPricing,
  type PiAiRuntime,
  type PiApiName,
} from './pi-ai-loader.ts';

export { isReasoningModel, type ActiveReasoningEffort, type ReasoningEffort };

export interface ModelImageAttachment {
  imageProfile?: ScreenImageProfile;
  type?: 'image' | 'file' | 'audio' | 'link'; kind?: 'image' | 'file' | 'audio' | 'link';
  mimeType?: string; mime?: string; dataUrl?: string; base64?: string; url?: string;
  localPath?: string; fileKey?: string; name?: string; detail?: 'auto' | 'low' | 'high';
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'; content: string;
  images?: ModelImageAttachment[]; attachments?: ModelImageAttachment[];
  toolCallId?: string; toolName?: string; toolCalls?: ToolCallSpec[];
  replay?: AssistantReplay;
  apiWorld?: ApiWorldState;
  apiMemory?: ApiMemoryState;
  transient?: true;
}

export type StreamEvent =
  | { type: 'stream_reset' }
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call_delta'; callId: string; tool?: string; argsDelta: string }
  | { type: 'usage'; usage: Partial<ModelUsage> }
  | { type: 'done'; stopReason: ModelResponse['stopReason'] };

export interface ModelRequest {
  model: string; system: string; messages: ModelMessage[]; tools: readonly ToolDeclaration[];
  sessionId?: string; cachedContent?: string;
  toolChoice?: ToolChoiceMode; maxTokens?: number; reasoningEffort?: ReasoningEffort;
  background?: boolean;
  stream?: boolean; onEvent?: (event: StreamEvent) => void;
  /** Each dispatch exposes a one-shot checkpoint for cancellation before the SDK settles. */
  beforeAttempt?: (sealUsage: () => Promise<void>) => void;
  /** Await durable accounting before retrying. Successful usage travels on ModelResponse. */
  onFailedAttemptUsage?: (usage: ModelUsage) => Promise<void>;
  onPayload?: (payload: Record<string, unknown>, model: Record<string, unknown>) => Record<string, unknown> | void | Promise<Record<string, unknown> | void>;
}

// Track one logical request, including nested same-slot retries inside a key pool.
export function trackStreamAttempts(req: ModelRequest) {
  let emitted = false;
  const { onEvent } = req;
  const request: ModelRequest = !onEvent ? req : {
    ...req,
    onEvent(event) {
      if (event.type === 'stream_reset') emitted = false;
      else if (event.type === 'thinking_delta' || event.type === 'text_delta' || event.type === 'tool_call_delta') emitted = true;
      onEvent(event);
    },
  };
  return {
    request,
    reset() {
      if (emitted) request.onEvent?.({ type: 'stream_reset' });
    },
  };
}

export interface ModelUsage {
  inputTokens: number;
  uncachedInputTokens?: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheHitRate?: number;
  costCents: number;
  /** Exact fractional USD cents before integer-cent rounding (for zero-drift multi-step accumulation). */
  rawCostCents?: number;
  /** Explicit billing classification (`local_free` for loopback services like Ollama / LM Studio). */
  billingMode?: 'billed' | 'local_free';
  /** True when neither a reported charge nor a local price is available. */
  pricingUnknown?: boolean;
}

export interface ModelResponseTiming {
  readonly requestDispatchedAtMs: number;
  readonly firstEventAtMs: number | null;
  readonly llmTtftMs: number | null;
  readonly durationMs: number;
}

export interface ModelResponse {
  text: string; thinking?: string; toolCalls: ToolCallSpec[]; usage: ModelUsage;
  stopReason: 'stop' | 'tool_calls' | 'length' | 'aborted';
  timing?: ModelResponseTiming;
  replay?: AssistantReplay;
}

export interface ModelProvider {
  readonly localFree?: boolean;
  readonly kind: 'openai' | 'anthropic' | 'gemini' | 'custom' | 'mock';
  generate(req: ModelRequest, signal?: AbortSignal): Promise<ModelResponse>;
}

export interface OpenAiCompatOptions {
  supportsUsageInStreaming?: boolean;
  supportsReasoningEffort?: boolean;
  maxTokensField?: 'max_tokens' | 'max_completion_tokens';
}

export interface CommonProviderOptions {
  retry?: RetryOptions | false; gate?: ConcurrencyGate;
  env?: NodeJS.ProcessEnv; pricing?: Record<string, ModelPricing>;
  /** Hard pre-flight contextWindow token cap (default: 400_000 for gemini/aistudio, 200_000 otherwise). */
  contextWindow?: number;
  /** Optional pre-built multi-key failover pool (sequential primary->backup, hot-reloadable). */
  keyPool?: ProviderKeyPool;
  /** Optional multi-key pool configuration (creates a KeyPoolModelProvider automatically). */
  keyPoolConfig?: Omit<KeyPoolOptions, 'provider'> & { provider?: string };
  /** Optional OpenAI-compatible endpoint compat overrides (maxTokensField, supportsReasoningEffort). */
  compat?: OpenAiCompatOptions;
  /** Timeout (ms) waiting for the first non-start SSE event (default: 60_000; 0 disables). */
  ttftTimeoutMs?: number;
  /** Timeout (ms) between consecutive SSE events after first chunk (default: 90_000; 0 disables). */
  chunkIdleTimeoutMs?: number;
  /** Optional injected pi-ai runtime loader (for deterministic offline/integration testing). */
  piAiRuntime?: PiAiRuntime;
}

export interface MockStepScript {
  text: string; thinking?: string; toolCalls?: ToolCallSpec[];
  usage?: Partial<ModelUsage>; costCents?: number; throwError?: string;
  stopReason?: ModelResponse['stopReason'];
}

export type ModelProviderConfig =
  | ({ kind: 'openai'; apiKey?: string; baseUrl?: string; apiMode?: 'chat' | 'responses'; background?: boolean; openaiBackground?: boolean; headers?: Record<string, string> } & CommonProviderOptions)
  | ({ kind: 'anthropic'; apiKey?: string; baseUrl?: string; version?: string; headers?: Record<string, string> } & CommonProviderOptions)
  | ({ kind: 'gemini'; apiKey?: string; baseUrl?: string; headers?: Record<string, string> } & CommonProviderOptions)
  | ({ kind: 'custom' | 'openai-compatible'; apiKey?: string; baseUrl?: string; apiMode?: 'chat' | 'responses' | 'anthropic'; background?: boolean; openaiBackground?: boolean; headers?: Record<string, string> } & CommonProviderOptions)
  | { kind: 'mock'; steps: MockStepScript[]; stepDelayMs?: number; defaultCostCents?: number };

export interface PiStreamResultMessage {
  content?: Array<{
    type: string;
    text?: string;
    thinking?: string;
    thinkingSignature?: string;
    redacted?: boolean;
    id?: string;
    name?: string;
    arguments?: Record<string, unknown>;
    thoughtSignature?: string;
    textSignature?: string;
  }>;
  usage?: {
    input?: number; output?: number; cacheRead?: number; cacheWrite?: number;
    cost?: { total?: number; totalFromProvider?: boolean };
  };
  stopReason?: string;
  errorMessage?: string;
  diagnostics?: Array<{ details?: { retryAfterMs?: number; delayMs?: number } }>;
}

export const DEFAULT_TTFT_TIMEOUT_MS = 60_000;
export const DEFAULT_CHUNK_IDLE_TIMEOUT_MS = 90_000;

async function toPiImages(
  msg: ModelMessage,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<Array<{ type: 'image'; data: string; mimeType: string }>> {
  const out: Array<{ type: 'image'; data: string; mimeType: string }> = [];
  for (const att of [...(msg.images ?? []), ...(msg.attachments ?? [])]) {
    signal?.throwIfAborted();
    if (!att || (att.type && att.type !== 'image') || (att.kind && att.kind !== 'image')) continue;
    let mimeType = (att.mimeType ?? att.mime ?? 'image/png').toLowerCase();
    let data = att.base64?.trim();
    let bytes: Buffer | undefined;
    const rawUrl = att.dataUrl?.trim() ?? att.url?.trim();
    if (!data && rawUrl?.startsWith('data:')) {
      const m = /^data:([^;,]+);base64,(.+)$/s.exec(rawUrl);
      if (m) { mimeType = m[1].toLowerCase(); data = m[2]; }
    } else if (!data && att.localPath) {
      // Reuse pre-compressed `.screen-v2.webp` for screen-v2 and unprofiled uploads while keeping pinned v1 histories byte-exact.
      const loaded = readLocalImageBytesSafely(att.localPath, {
        env,
        preferScreenWebp: att.imageProfile !== 'screen-v1',
      });
      if (loaded) {
        mimeType = loaded.mimeType;
        bytes = loaded.buffer;
      }
    }
    if (!data && !bytes) continue;
    // V1 used the padded base64 length of 10 MiB as its cutoff. Preserve it
    // exactly for old histories while allowing new uploads through 25 MiB.
    // Unprofiled inbound images (e.g. Feishu) also run screen-v2 pre-compression
    // with normalizeUploadImage fallback for >5MB raw payloads or non-native formats.
    const profile = att.imageProfile;
    const limit = profile === 'screen-v1' ? MAX_LOCAL_IMAGE_BYTES : MAX_UPLOADED_IMAGE_BYTES;
    const length = bytes ? Math.ceil(bytes.length / 3) * 4 : data!.length;
    let image: { data: string; mimeType: string } | null = null;
    if (length <= Math.ceil(limit / 3) * 4) {
      const rawBytes = bytes ?? Buffer.from(data!, 'base64');
      if (profile === 'screen-v1') {
        image = await renderScreenImage(rawBytes, mimeType, 'screen-v1');
      } else {
        image = await renderScreenImage(rawBytes, mimeType, 'screen-v2');
        const needsFallbackNormalize =
          !image &&
          (length > MAX_MODEL_IMAGE_BASE64_BYTES ||
            (mimeType !== 'image/png' &&
              mimeType !== 'image/jpeg' &&
              mimeType !== 'image/webp' &&
              mimeType !== 'image/gif'));
        if (needsFallbackNormalize) {
          image = await normalizeUploadImage(rawBytes).catch(() => null);
        }
      }
    }
    out.push({ type: 'image', ...(image ?? { data: data || bytes!.toString('base64'), mimeType }) });
  }
  return out;
}

export async function toPiMessages(
  messages: readonly ModelMessage[],
  api: PiApiName,
  provider: string,
  model: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  scope?: string,
): Promise<Array<Record<string, unknown>>> {
  const now = Date.now();
  const out: Array<Record<string, unknown>> = [];
  const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const pushUser = (blocks: Array<Record<string, unknown>>) => {
    if (blocks.length === 0) return;
    const prev = out[out.length - 1];
    if (api === 'anthropic-messages' && prev?.role === 'user' && Array.isArray(prev.content)) {
      prev.content.push(...blocks);
      return;
    }
    out.push({ role: 'user', content: blocks, timestamp: now });
  };
  for (const m of sanitizeToolHistory(messages)) {
    if (m.role === 'system') {
      if (m.content.trim()) pushUser([{ type: 'text', text: m.content }]);
    } else if (m.role === 'user') {
      const blocks: Array<Record<string, unknown>> = [...(m.content.trim() ? [{ type: 'text', text: m.content }] : []), ...await toPiImages(m, env, signal)];
      // Anthropic requires a tool_result followed by any runtime text in the
      // same user message. OpenAI Chat/Responses and Gemini accept a following
      // user/content item, which keeps the runtime frame out of the tool output
      // text and leaves cache markers on the stable tool result block.
      const prev = out.at(-1);
      if (m.apiWorld && api === 'anthropic-messages' && prev?.role === 'toolResult' && Array.isArray(prev.content)) prev.content.push(...blocks);
      else pushUser(blocks);
    } else if (m.role === 'assistant') {
      const blocks = piAssistantBlocks(m, api, scope);
      if (blocks.length === 0) continue;
      const prev = out[out.length - 1];
      if (api === 'anthropic-messages' && prev?.role === 'assistant' && Array.isArray(prev.content)) {
        prev.content.push(...blocks);
        if (m.toolCalls?.length) prev.stopReason = 'toolUse';
      } else {
        out.push({ role: 'assistant', content: blocks, api, provider, model, usage: zeroUsage, stopReason: m.toolCalls?.length ? 'toolUse' : 'stop', timestamp: now });
      }
    } else if (m.role === 'tool' && m.toolCallId) {
      out.push({ role: 'toolResult', toolCallId: m.toolCallId, toolName: m.toolName ?? 'tool', content: [{ type: 'text', text: m.content }], isError: false, timestamp: now });
    }
  }
  if (api === 'anthropic-messages') {
    if (out.length === 0) out.push({ role: 'user', content: [{ type: 'text', text: '(continue)' }], timestamp: now });
    else if (out[0]?.role !== 'user') out.unshift({ role: 'user', content: [{ type: 'text', text: '(continue)' }], timestamp: now });
  }
  return out;
}

const OPENAI_MAX_COMPLETION_TOKENS_MODEL_RE = /^(?:o1|o3|o4|gpt-5|gpt-6|gpt-reserve|codex)(?:[-_./]|$)/i;

export function resolveEffort(
  req: ModelRequest,
  env: NodeJS.ProcessEnv,
  kind: 'openai' | 'anthropic' | 'gemini' | 'custom',
  opts?: { api?: PiApiName; modelId?: string; baseUrl?: string },
): ActiveReasoningEffort | null {
  const explicitRaw = req.reasoningEffort ?? env.LEAF_REASONING_EFFORT;
  if (explicitRaw !== undefined && explicitRaw.trim().length > 0) {
    const raw = explicitRaw.trim().toLowerCase();
    if (raw === 'none' || raw === 'off') return null;
    if (raw === 'minimal' || raw === 'low' || raw === 'medium' || raw === 'high' || raw === 'xhigh' || raw === 'max') {
      return raw;
    }
    return null;
  }
  const targetModel = opts?.modelId ?? req.model;
  if (kind === 'gemini' && isReasoningModel('google-generative-ai', targetModel)) {
    return 'medium';
  }
  return null;
}

export function resolveOpenAiMaxTokensField(
  modelId: string,
  compat: OpenAiCompatOptions | undefined,
  env: NodeJS.ProcessEnv,
): 'max_tokens' | 'max_completion_tokens' {
  if (compat?.maxTokensField) return compat.maxTokensField;
  const envField = env.LEAF_OPENAI_MAX_TOKENS_FIELD?.trim();
  if (envField === 'max_tokens' || envField === 'max_completion_tokens') return envField;
  const stripped = stripApiModelPrefix(modelId);
  const bareModel = stripped.includes('/') ? stripped.slice(stripped.lastIndexOf('/') + 1) : stripped;
  return OPENAI_MAX_COMPLETION_TOKENS_MODEL_RE.test(bareModel) ? 'max_completion_tokens' : 'max_tokens';
}

export function parseOptionalBoolEnv(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'no') return false;
  return undefined;
}

export function resolveTimeoutMs(explicit: number | undefined, envVal: string | undefined, fallback: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit)) return Math.max(0, Math.floor(explicit));
  if (envVal !== undefined && envVal.trim().length > 0) {
    const parsed = Number(envVal.trim());
    if (Number.isFinite(parsed)) return Math.max(0, Math.floor(parsed));
  }
  return fallback;
}

/**
 * Sanitizes Gemini `contents` payload in place:
 * 1. Remaps `functionResponse.name` from the originating `functionCall.name` by call id.
 * 2. Evaluates `thoughtSignature` at the assistant content turn level: per Gemini 3/4 spec,
 *    only the FIRST `functionCall` part in a parallel multi-tool-call turn carries
 *    `thoughtSignature`. When the first `functionCall` is signed, ALL parallel `functionCall`
 *    parts in that turn and their matching `functionResponse` parts remain native structured
 *    parts; only turns where even the first `functionCall` lacks a signature downgrade to text.
 */
export function sanitizeGeminiPayloadContents(contents: unknown): void {
  if (!Array.isArray(contents)) return;
  let prevFcHasAny = false;
  let prevFcTurnSigned = false;
  let prevFcNameById = new Map<string, string>();
  let prevFcIds = new Set<string>();

  for (const c of contents) {
    if (!c || typeof c !== 'object' || !Array.isArray((c as any).parts)) continue;
    const parts = (c as any).parts as any[];
    const firstFcPart = parts.find((p: any) => Boolean(p?.functionCall));
    const hasFc = Boolean(firstFcPart);
    const hasFr = parts.some((p: any) => Boolean(p?.functionResponse));

    let turnIsSigned = false;
    const turnNameById = new Map<string, string>();
    const turnIds = new Set<string>();
    if (hasFc) {
      const sig = firstFcPart?.thoughtSignature;
      turnIsSigned = typeof sig === 'string' ? sig.trim().length > 0 : Boolean(sig);
      for (const p of parts) {
        const fc = p?.functionCall;
        if (!fc) continue;
        const fcId = typeof fc.id === 'string' && fc.id.length > 0 ? fc.id : null;
        if (fcId !== null) {
          turnIds.add(fcId);
          if (typeof fc.name === 'string' && fc.name.length > 0) {
            turnNameById.set(fcId, fc.name);
          }
        }
      }
    }

    (c as any).parts = parts.map((p: any) => {
      if (p?.functionCall && !turnIsSigned) {
        const fc = p.functionCall;
        return { text: `[tool_call id=${fc.id ?? 'unknown'} name=${fc.name ?? 'unknown'}] ${JSON.stringify(fc.args ?? {})}` };
      }
      if (p?.functionResponse) {
        const fr = p.functionResponse;
        const frId = typeof fr.id === 'string' && fr.id.length > 0 ? fr.id : null;
        if (frId !== null && prevFcNameById.has(frId)) {
          fr.name = prevFcNameById.get(frId);
        }
        const matchesPrevTurn =
          prevFcHasAny &&
          prevFcTurnSigned &&
          (frId === null || prevFcIds.size === 0 || prevFcIds.has(frId));
        if (!matchesPrevTurn) {
          return { text: `[tool_result id=${fr.id ?? 'unknown'} name=${fr.name ?? 'unknown'}] ${JSON.stringify(fr.response ?? {})}` };
        }
      }
      return p;
    });

    if (hasFc) {
      prevFcHasAny = true;
      prevFcTurnSigned = turnIsSigned;
      prevFcNameById = turnNameById;
      prevFcIds = turnIds;
    } else if (!hasFr) {
      prevFcHasAny = false;
      prevFcTurnSigned = false;
      prevFcNameById = new Map();
      prevFcIds = new Set();
    }
  }
}

function reportedCostCents(usage: PiStreamResultMessage['usage']): number | undefined {
  // pi-ai also populates total for catalog estimates. Only a provider total (USD)
  // can override Leaf pricing, including an explicit zero on a free route.
  const cost = usage?.cost;
  if (cost?.totalFromProvider !== true || typeof cost.total !== 'number' || cost.total < 0) return undefined;
  const microcents = Math.round(cost.total * 1e8);
  return Number.isSafeInteger(microcents) ? microcents / 1e6 : undefined;
}

interface PiUsageOptions {
  kind: 'openai' | 'anthropic' | 'gemini' | 'custom';
  reqModel: string;
  msg: PiStreamResultMessage;
  pricing?: Record<string, ModelPricing>;
  env: NodeJS.ProcessEnv;
  baseUrl?: string;
}

function nonNegInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(v)) : 0;
}

// pi-ai throws on response.failed before copying usage into its terminal message.
// Responses includes both cache categories in input_tokens, unlike pi-ai's input.
export function failedResponsesUsage(event: unknown): PiStreamResultMessage['usage'] {
  const ev = event as { type?: string; response?: { usage?: {
    input_tokens?: number; output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  } } } | undefined;
  if (ev?.type !== 'response.failed') return;
  const usage = ev.response?.usage;
  if (!usage) return;
  const cacheRead = nonNegInt(usage.input_tokens_details?.cached_tokens);
  const cacheWrite = nonNegInt(usage.input_tokens_details?.cache_write_tokens);
  return {
    input: Math.max(0, nonNegInt(usage.input_tokens) - cacheRead - cacheWrite),
    output: nonNegInt(usage.output_tokens), cacheRead, cacheWrite,
  };
}

export function buildPiUsage({ kind, reqModel, msg, pricing, env, baseUrl }: PiUsageOptions): ModelUsage {
  const uncachedInputTokens = nonNegInt(msg.usage?.input);
  const cacheReadTokens = nonNegInt(msg.usage?.cacheRead);
  const cacheWriteTokens = nonNegInt(msg.usage?.cacheWrite);
  const inputTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens;
  const outputTokens = nonNegInt(msg.usage?.output);
  const cacheHitRate = inputTokens > 0 ? Math.max(0, Math.min(1, cacheReadTokens / inputTokens)) : 0;
  const localFree = isLoopbackBaseUrl(baseUrl);
  const knownCents = localFree ? 0 : reportedCostCents(msg.usage);
  const { exactCents: rawCostCents, pricingUnknown } = knownCents !== undefined
    ? { exactCents: knownCents, pricingUnknown: false }
    : estimateCostDetail(kind, reqModel, uncachedInputTokens, outputTokens, {
        pricing,
        env,
        baseUrl,
        cacheReadTokens,
        cacheWriteTokens,
      });
  const costCents = Math.round(rawCostCents);
  const billingMode: ModelUsage['billingMode'] = localFree ? 'local_free' : 'billed';
  return {
    inputTokens,
    uncachedInputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheHitRate,
    costCents,
    rawCostCents,
    billingMode,
    ...(pricingUnknown ? { pricingUnknown: true } : {}),
  };
}

export function buildPiStreamResponse(opts: PiUsageOptions & {
  req: ModelRequest;
  scope?: string;
  responseRetryAfterMs?: number;
  signal?: AbortSignal;
  requestDispatchedAtMs: number;
  firstEventAtMs: number | null;
}): ModelResponse {
  const { kind, req, msg, signal, requestDispatchedAtMs, firstEventAtMs } = opts;
  if (msg.stopReason === 'aborted' || signal?.aborted) {
    const e = new Error('The operation was aborted');
    e.name = 'AbortError';
    throw e;
  }
  if (msg.stopReason === 'error') {
    const errMsg = msg.errorMessage ?? `${kind} provider error`;
    const m = /^(\d{3})\b|\b(?:HTTP|status)\s*[:=]?\s*(\d{3})\b/i.exec(errMsg);
    const status = m ? Number(m[1] ?? m[2]) : undefined;
    const retryAfterMs = opts.responseRetryAfterMs ?? msg.diagnostics?.map((d) => d.details?.retryAfterMs ?? d.details?.delayMs).find((v) => typeof v === 'number');
    if (status) throw new ProviderHttpError({ provider: kind, status, body: errMsg, retryAfterMs });
    throw new Error(errMsg);
  }
  const blocks = msg.content ?? [];
  const text = blocks.filter((b) => b.type === 'text' && b.text).map((b) => b.text!).join('');
  const replay = opts.scope && captureAssistantReplay(blocks, opts.scope);
  const thinking = blocks.filter((b) => b.type === 'thinking' && !b.redacted && b.thinking).map((b) => b.thinking!).join('');
  const toolCalls: ToolCallSpec[] = blocks.filter((b) => b.type === 'toolCall' && b.id && b.name)
    .map((b) => ({ callId: b.id!, tool: b.name!, args: b.arguments ?? {}, ...(b.thoughtSignature ? { thoughtSignature: b.thoughtSignature } : {}) }));
  const rawStopReason = typeof msg.stopReason === 'string' ? msg.stopReason.trim().toLowerCase() : '';
  const stopReason: ModelResponse['stopReason'] =
    rawStopReason === 'length' || rawStopReason === 'max_tokens'
      ? 'length'
      : toolCalls.length > 0 || msg.stopReason === 'toolUse'
        ? 'tool_calls'
        : 'stop';
  const usage = buildPiUsage(opts);
  const responseDoneAtMs = Date.now();
  const timing: ModelResponseTiming = {
    requestDispatchedAtMs,
    firstEventAtMs,
    llmTtftMs: firstEventAtMs !== null ? Math.max(0, firstEventAtMs - requestDispatchedAtMs) : null,
    durationMs: Math.max(0, responseDoneAtMs - requestDispatchedAtMs),
  };
  req.onEvent?.({ type: 'usage', usage });
  req.onEvent?.({ type: 'done', stopReason });
  return { text, ...(thinking ? { thinking } : {}), ...(replay ? { replay } : {}), toolCalls, usage, stopReason, timing };
}

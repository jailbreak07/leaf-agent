// AgyStreamJsonDriver implementing HarnessDriver over StreamJsonSessionSpi, plus pure wire parsers.
// Preserves full production parity: step_update/assistant/thinking/tool_use/tool_result/result/error/init,
// Warm-cache contextTokens, --resume/--model/--effort, isolated HOME, and vendor-neutral failure classification.

import {
  hasModelFlagArg,
  isHarnessEffort,
  type HarnessCapabilities,
  type HarnessEffort,
  type HarnessOpenOptions,
  type HarnessSandboxMode,
  type RuntimePermissionMode,
} from '../contracts/driver.ts';
import { isAgyNoEffortModel } from '../../../platform/src/index.ts';
import { classifyFailure, type ClassifiedFailure } from '../contracts/failure.ts';
import type {
  NormalizedToolInput, NormalizedToolOutput, RuntimeEventBody, UsageKind, UsageSnapshot,
} from '../contracts/records.ts';
import {
  asJsonObject as asObj, classifyStreamJsonWireError, extractStreamJsonErrorsArray,
  extractStreamJsonHttpStatus, nonEmptyString as nonEmpty, nonNegativeNumber as nonNegNum,
  parseStreamJsonObjectLine, pushContentBlockDeltaEvents, StreamJsonCliDriverBase, stripModelPrefixes,
  type PreparedStreamJsonDriverEnv,
  type StreamJsonCliDriverOptions, type StreamJsonLineAdapter, type StreamJsonParsedLine,
  type StreamJsonTurnContext,
} from './stream-json-session.ts';
import { ensureAgyIsolatedHomeConfig, withAgyProfileArgs } from '../spawner/agy-home-policy.ts';

// Matches `agy --help`: `--effort (low|medium|high|xhigh|max)` (`'none'`/`'minimal'`/`'persistent'` are omitted).
const VALID_AGY_EFFORTS = new Set<HarnessEffort>(['low', 'medium', 'high', 'xhigh', 'max']);
const WRITING_TOOL_RE = /(?:write|edit|patch|replace|create|delete|remove|run_command|bash|shell|exec)/i;
export const AGY_TOOL_INPUT_MAX_BYTES = 32 * 1024;
export const AGY_TOOL_OUTPUT_MAX_BYTES = 16 * 1024;
export const AGY_MAX_STDIN_FRAME_BYTES = 185_000;
const AGY_TOOL_INPUT_SUMMARY_MAX_CHARS = 160;
const AGY_TOOL_OUTPUT_SUMMARY_MAX_CHARS = 320;
const AGY_NON_CMD_TOOLS = new Set(['read_file', 'read', 'view_file', 'view_file_outline', 'view_code_item', 'cat', 'grep', 'grep_search', 'search', 'find_by_name', 'glob', 'ripgrep', 'rg', 'edit_file', 'write_file', 'write', 'edit', 'patch', 'apply_patch', 'replace_file_content', 'multi_replace_file_content', 'create_file', 'write_to_file']);
const AGY_USER_POST_RE = /\bctx(?:\.(?:exe|cmd|bat|ps1))?["']?\s+post\b(?:[^\n;&|]|`\r?\n)*?--to(?:\s+|=)["']?(?:[^"'\s;&|]*,)?user\b/i;
const AGY_STANDALONE_QUOTA_NOTICE_RE =
  /^\s*(?:⚠\uFE0F?\s*)?Individual quota reached\. Please upgrade your subscription to increase your limits\. Resets in (?=\d)(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?\.\s*$/u;

const extractSessionId = (o: Record<string, unknown>): string | null =>
  nonEmpty(o.session_id) ?? nonEmpty(o.sessionId) ?? nonEmpty(o.sessionID) ?? nonEmpty(o.conversation_id) ?? nonEmpty(o.conversationId);

/**
 * Matches agy 1.5.12+/1.5.25 standalone individual-quota synthetic response (emitted with `stop_reason: "end_turn"`
 * and `exitCode: 0` without `error` / `is_error` or model step usage).
 */
export function extractAgyStandaloneQuotaFailure(
  text: string | undefined,
  nowMs: number,
): ClassifiedFailure | null {
  if (typeof text !== 'string' || text.length === 0 || text.length > 512) return null;
  const match = AGY_STANDALONE_QUOTA_NOTICE_RE.exec(text);
  if (!match) return null;
  const seconds =
    Number(match[1] ?? 0) * 3_600 +
    Number(match[2] ?? 0) * 60 +
    Number(match[3] ?? 0);
  const retryAfterMs = seconds * 1_000;
  const base = classifyFailure({ message: text.trim(), observedAtMs: nowMs }, nowMs);
  return {
    ...base,
    kind: 'quota',
    code: base.code ?? 'individual_quota_reached',
    retryable: false,
    retryAfterMs,
    resetsAtMs: nowMs + retryAfterMs,
  };
}

function hasPositiveUsageTokens(rawUsage: unknown): boolean {
  const rec = asObj(rawUsage);
  if (!rec) return false;
  const fields = [
    rec.input_tokens, rec.inputTokens, rec.prompt_tokens, rec.promptTokens, rec.prompt_token_count,
    rec.output_tokens, rec.outputTokens, rec.completion_tokens, rec.completionTokens, rec.candidates_token_count,
    rec.thinking_tokens, rec.thinkingTokens, rec.thought_tokens, rec.thoughtTokens,
    rec.cache_read_tokens, rec.cache_read_input_tokens, rec.cacheReadTokens, rec.cached_content_token_count,
    rec.cached_input_tokens, rec.cachedInputTokens,
    rec.cache_write_tokens, rec.cache_creation_tokens, rec.cache_creation_input_tokens, rec.cacheWriteTokens,
    rec.total_tokens, rec.totalTokens,
  ];
  return fields.some((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
}

export const AGY_DEFAULT_CLI_ARGS: readonly string[] = [
  '--input-format', 'stream-json', '--output-format', 'stream-json', '--mode', 'auto', '--dangerously-skip-permissions',
];
export const AGY_ARG_PROMPT_CLI_ARGS: readonly string[] = [
  '--output-format', 'stream-json', '--mode', 'auto', '--dangerously-skip-permissions', '-p', '{{prompt}}',
];

export interface AgyCliArgsRequest {
  readonly resumeSessionId?: string | null;
  readonly model?: string;
  readonly effort?: HarnessEffort;
  readonly sandboxMode?: HarnessSandboxMode;
  readonly permissionMode?: RuntimePermissionMode;
  readonly interactionMode?: 'default' | 'plan';
  /** Optional custom template mode override (replaces `--mode <val>` inside `baseArgs`). */
  readonly mode?: string;
  /** Optional pre-rendered custom template head args (operator `LEAF_DELEGATE_AGY_ARGS` or `promptMode='arg'`). */
  readonly baseArgs?: readonly string[];
  /** Optional trailing prompt tokens kept after injected/extra args. */
  readonly tailArgs?: readonly string[];
  readonly modelFlag?: string;
  readonly resumeFlag?: string;
  readonly effortFlag?: string;
  readonly skipModelInjection?: boolean;
  readonly skipResumeInjection?: boolean;
  readonly skipEffortInjection?: boolean;
  readonly extraArgs?: readonly string[];
}

const AGY_SENTINEL_MODELS = new Set<string>(['default', 'auto', 'none', 'mock', 'agy', 'agy-cli', 'antigravity', 'agy-stream-json']);

const AGY_MODEL_PREFIXES = ['agy-stream-json/', 'agy-cli/', 'antigravity/', 'agy/'] as const;

export function normalizeAgyModelName(rawModel: string | null | undefined): string | undefined {
  return stripModelPrefixes(
    rawModel,
    (lower) => AGY_SENTINEL_MODELS.has(lower) || lower.startsWith('mock/') || lower.startsWith('delegate:') || lower.startsWith('api:'),
    AGY_MODEL_PREFIXES,
  );
}

export function formatAgyStreamJsonInput(prompt: string): string {
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content: prompt } })}\n`;
}

export function agyModelHasPinnedEffort(model: string | undefined): boolean {
  return Boolean(model && /-(?:minimal|low|medium|high|xhigh|max)$/i.test(model.trim()));
}

/** Validates a requested effort for direct `agy` CLI without silently rewriting unsupported values. */
export function normalizeAgyCliEffort(
  effort: HarnessEffort | undefined,
  model?: string | null,
): HarnessEffort | undefined {
  if (!effort || !isHarnessEffort(effort) || effort === 'none') return undefined;
  const normalizedModel = normalizeAgyModelName(model);
  if (isAgyNoEffortModel(normalizedModel)) return undefined;
  if (agyModelHasPinnedEffort(normalizedModel)) return undefined;
  return VALID_AGY_EFFORTS.has(effort) ? effort : undefined;
}

function assertNoForbiddenAgyAgentFlag(args: readonly string[]): void {
  if (args.some((arg) => arg === '--agent' || arg.startsWith('--agent='))) {
    throw new Error('Forbidden agy flag "--agent": native agy defaults must not be overridden');
  }
}

function stripAgyEffortTokens(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === '--') {
      out.push(...tokens.slice(i));
      break;
    }
    if (token === '--effort') {
      if (i + 1 < tokens.length) i += 1;
      continue;
    }
    if (token.startsWith('--effort=')) continue;
    out.push(token);
  }
  return out;
}

/**
 * Clamps agy CLI tokens for read-only / plan execution: forces `--mode plan` (blocking `--mode auto`
 * and `--mode accept-edits`) while preserving headless `--dangerously-skip-permissions` so non-TTY
 * read-only workers do not auto-deny read-only shell commands.
 */
export function clampAgyReadOnlyTokens(
  tokens: readonly string[],
): { args: string[]; hasMode: boolean; hasSkipPermissions: boolean } {
  const out: string[] = [];
  let hasMode = false;
  let hasSkipPermissions = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok === '--') {
      out.push(...tokens.slice(i));
      break;
    }
    if (tok === '--dangerously-skip-permissions' || tok.startsWith('--dangerously-skip-permissions=')) {
      hasSkipPermissions = true;
      out.push(tok);
      continue;
    }
    if (tok === '--mode') {
      hasMode = true;
      out.push('--mode', 'plan');
      if (i + 1 < tokens.length) i += 1;
      continue;
    }
    if (tok.startsWith('--mode=')) {
      hasMode = true;
      out.push('--mode=plan');
      continue;
    }
    out.push(tok);
  }
  return { args: out, hasMode, hasSkipPermissions };
}

export function buildAgyCliArgs(req: AgyCliArgsRequest): string[] {
  const resume = nonEmpty(req.resumeSessionId);
  const model = normalizeAgyModelName(req.model);
  const isCustomBase = req.baseArgs !== undefined;
  const normalizedMode = nonEmpty(req.mode)?.toLowerCase();
  const isReadOnly =
    req.sandboxMode === 'read_only' ||
    req.interactionMode === 'plan' ||
    normalizedMode === 'plan' ||
    normalizedMode === 'read_only' ||
    normalizedMode === 'read-only';

  let head = isCustomBase ? [...req.baseArgs!] : ['--input-format', 'stream-json', '--output-format', 'stream-json'];
  let extraArgs = [...(req.extraArgs ?? [])];
  if (isCustomBase && req.mode && !isReadOnly) {
    for (let i = 0; i < head.length; i += 1) {
      if (head[i] === '--') break;
      if (head[i] === '--mode' && i + 1 < head.length) {
        head[i + 1] = req.mode;
        i += 1;
      } else if (head[i]!.startsWith('--mode=')) {
        head[i] = `--mode=${req.mode}`;
      }
    }
  }
  const tail = req.tailArgs ? [...req.tailArgs] : [];
  const injected: string[] = [];

  const modelFlag = req.modelFlag ?? '--model';
  const resumeFlag = req.resumeFlag ?? '--resume';
  const effortFlag = req.effortFlag ?? '--effort';
  const validEffort = normalizeAgyCliEffort(req.effort, model);
  if (isAgyNoEffortModel(model)) {
    head = stripAgyEffortTokens(head);
    extraArgs = stripAgyEffortTokens(extraArgs);
  }
  if (!isCustomBase) {
    if (resume && resumeFlag && !req.skipResumeInjection) injected.push(resumeFlag, resume);
    if (model && modelFlag && !req.skipModelInjection) injected.push(modelFlag, model);
    if (validEffort && effortFlag && !req.skipEffortInjection) {
      injected.push(effortFlag, validEffort);
    }
  } else {
    if (model && modelFlag && !req.skipModelInjection && !hasModelFlagArg(head, modelFlag)) injected.push(modelFlag, model);
    if (resume && resumeFlag && !req.skipResumeInjection && !head.includes(resumeFlag)) injected.push(resumeFlag, resume);
    if (validEffort && effortFlag && !req.skipEffortInjection && !head.includes(effortFlag)) {
      injected.push(effortFlag, validEffort);
    }
  }

  if (isReadOnly) {
    const headClamped = clampAgyReadOnlyTokens(head);
    const extraClamped = clampAgyReadOnlyTokens(extraArgs);
    head = headClamped.args;
    extraArgs = extraClamped.args;
    if (!headClamped.hasMode && !extraClamped.hasMode) {
      injected.push('--mode', 'plan');
    }
    if (
      req.permissionMode !== 'supervised' &&
      !headClamped.hasSkipPermissions &&
      !extraClamped.hasSkipPermissions
    ) {
      injected.push('--dangerously-skip-permissions');
    }
  } else if (!isCustomBase) {
    if (req.permissionMode === 'accept_edits') injected.push('--mode', 'accept-edits');
    else if (req.permissionMode === 'auto') injected.push('--mode', 'auto', '--dangerously-skip-permissions');
    else if (req.permissionMode !== 'supervised') injected.push('--dangerously-skip-permissions');
  }

  const args = tail.length > 0 && (injected.length > 0 || extraArgs.length > 0)
    ? [...head, ...injected, ...extraArgs, ...tail]
    : [...head, ...tail, ...injected, ...extraArgs];
  assertNoForbiddenAgyAgentFlag(args);
  return args;
}

export interface NormalizeUsageOptions {
  readonly cacheSemantics?: 'auto' | 'additive' | 'subset';
  readonly usageKind?: UsageKind;
  /** When false, only populate `contextTokens` from explicit provider `context_tokens`/`contextTokens` (never synthesize from multi-step cumulative totals). */
  readonly synthesizeContextTokens?: boolean;
}

/**
 * Normalizes raw usage into UsageSnapshot with accurate contextTokens:
 * - Anthropic additive convention (`cache_read_tokens` / `cache_read_input_tokens`): `input + cacheRead + cacheWrite`.
 * - OpenAI/Codex subset convention (`cached_input_tokens` / `*_tokens_details.cached_tokens`): `cached` is a subset of `input`,
 *   so `contextTokens = max(input, cacheRead) + cacheWrite` (never 2x double-counted).
 */
const usdToCents = (usd: number): number => Math.round(usd * 100 * 1e6) / 1e6;

export function normalizeAgyUsage(
  raw: unknown,
  extraCostUsd?: unknown,
  opts?: NormalizeUsageOptions,
): UsageSnapshot | null {
  const u = asObj(raw) ?? {};
  const inputDetails = asObj(u.input_tokens_details ?? u.prompt_tokens_details);
  const outputDetails = asObj(u.output_tokens_details ?? u.completion_tokens_details);
  const inputTokens = nonNegNum(u.input_tokens ?? u.inputTokens ?? u.prompt_tokens ?? u.promptTokens ?? u.prompt_token_count);
  const outputTokens = nonNegNum(u.output_tokens ?? u.outputTokens ?? u.completion_tokens ?? u.completionTokens ?? u.candidates_token_count);
  const additiveThinking = nonNegNum(
    u.thinking_tokens ?? u.thinkingTokens ?? u.thought_tokens ?? u.thoughtTokens,
  );
  const subsetReasoning = nonNegNum(
    outputDetails?.reasoning_tokens ??
      outputDetails?.reasoningTokens ??
      outputDetails?.reasoning_output_tokens ??
      u.reasoning_tokens ??
      u.reasoningTokens ??
      u.reasoning_output_tokens ??
      u.reasoningOutputTokens,
  );
  const thinkingTokens = additiveThinking ?? subsetReasoning;
  const additiveCacheRead = nonNegNum(
    u.cache_read_tokens ?? u.cache_read_input_tokens ?? u.cacheReadTokens ?? u.cached_content_token_count,
  );
  const subsetCacheRead = nonNegNum(
    u.cached_input_tokens ?? u.cachedInputTokens ?? u.cached_tokens ?? inputDetails?.cached_tokens ?? inputDetails?.cachedTokens,
  );
  const cacheReadTokens = additiveCacheRead ?? subsetCacheRead;
  const cacheWriteTokens = nonNegNum(
    u.cache_write_tokens ??
      u.cache_creation_tokens ??
      u.cache_creation_input_tokens ??
      u.cache_write_input_tokens ??
      u.cacheWriteInputTokens ??
      u.cacheWriteTokens,
  );
  const rawContext = nonNegNum(u.context_tokens ?? u.contextTokens);
  const rawTotal = nonNegNum(u.total_tokens ?? u.totalTokens);
  const costUsd = nonNegNum(u.cost_usd ?? u.costUsd ?? u.total_cost_usd ?? extraCostUsd);
  const costCents = nonNegNum(u.costCents ?? u.cost_cents) ?? (costUsd !== undefined ? usdToCents(costUsd) : undefined);

  const hasCounters = [inputTokens, outputTokens, thinkingTokens, cacheReadTokens, cacheWriteTokens, rawTotal]
    .some((v) => v !== undefined);
  if (!hasCounters && rawContext === undefined && costCents === undefined) return null;
  const inTok = inputTokens ?? 0, outTok = outputTokens ?? 0;
  const hasCtx = inputTokens !== undefined || cacheReadTokens !== undefined || cacheWriteTokens !== undefined;
  const mode = opts?.cacheSemantics ?? 'auto';
  const isSubsetCache =
    mode === 'subset'
      ? true
      : mode === 'additive'
        ? false
        : subsetCacheRead !== undefined &&
          additiveCacheRead === undefined &&
          (cacheWriteTokens === undefined || cacheWriteTokens === 0) &&
          (inputTokens === undefined || subsetCacheRead <= inputTokens);
  const isSubsetThinking =
    subsetReasoning !== undefined &&
    additiveThinking === undefined &&
    (outputTokens === undefined || subsetReasoning <= outputTokens);
  const computedContext = isSubsetCache
    ? Math.max(inTok, cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
    : inTok + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const usageKind =
    opts?.usageKind ??
    (u.usageKind === 'step' || u.usageKind === 'turn_total' || u.usageKind === 'cumulative_session'
      ? u.usageKind
      : undefined);
  const shouldSynthesizeContext =
    opts?.synthesizeContextTokens !== undefined
      ? opts.synthesizeContextTokens
      : usageKind !== 'cumulative_session';
  const contextTokens = rawContext ?? (shouldSynthesizeContext && hasCtx ? computedContext : undefined);
  const outputForTotal = isSubsetThinking ? Math.max(outTok, thinkingTokens ?? 0) : outTok + (thinkingTokens ?? 0);
  const totalTokens =
    rawTotal ??
    (isSubsetCache
      ? computedContext + outputForTotal
      : inTok + outputForTotal + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0));
  return {
    inputTokens: inTok, outputTokens: outTok,
    ...(!hasCounters && costCents !== undefined ? { costOnly: true as const } : { totalTokens }),
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(usageKind !== undefined ? { usageKind } : {}),
    ...(costCents !== undefined ? { costCents } : {}),
  };
}

function safeSliceChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  // A sliced V8 string can otherwise keep the entire CLI frame alive.
  return Buffer.from(text.slice(0, end)).toString('utf8');
}

function compactOneLineSummary(raw: string, maxChars: number): string | undefined {
  if (maxChars <= 0 || !raw) return undefined;
  const sample = safeSliceChars(raw.trimStart(), maxChars * 4);
  const oneLine = sample.replace(/\s+/g, ' ').trim();
  if (!oneLine) return undefined;
  return oneLine.length > maxChars ? `${safeSliceChars(oneLine, maxChars - 1)}…` : oneLine;
}

export function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    let end = mid;
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    if (Buffer.byteLength(text.slice(0, end), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  // A sliced V8 string can otherwise keep the entire CLI frame alive.
  return Buffer.from(text.slice(0, end)).toString('utf8');
}

/** Caps tool text to `maxBytes` UTF-8 bytes with an explicit byte-count truncation marker. */
export function capAgyToolOutputText(text: string, maxBytes = AGY_TOOL_OUTPUT_MAX_BYTES): string {
  if (maxBytes <= 0) return '';
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) return text;
  const formatMarker = (omitted: number) => `\n…[truncated: ${omitted} of ${totalBytes} bytes omitted]`;
  const worstMarkerBytes = Buffer.byteLength(formatMarker(totalBytes), 'utf8');
  if (worstMarkerBytes > maxBytes) return sliceUtf8Prefix(text, maxBytes);
  const prefix = sliceUtf8Prefix(text, maxBytes - worstMarkerBytes);
  const omittedBytes = totalBytes - Buffer.byteLength(prefix, 'utf8');
  return `${prefix}${formatMarker(omittedBytes)}`;
}

function extractTextFromBlocks(v: unknown): string | undefined {
  if (!Array.isArray(v)) return undefined;
  const parts: string[] = [];
  for (const item of v) {
    const block = asObj(item);
    if (block && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

export function capOversizedValue(value: unknown, maxBytes: number, collapseTextBlocks: boolean, depth = 0): unknown {
  if (typeof value === 'string') {
    return Buffer.byteLength(value, 'utf8') > maxBytes ? capAgyToolOutputText(value, maxBytes) : value;
  }
  if (depth >= 4) return value;
  if (Array.isArray(value)) {
    if (collapseTextBlocks) {
      const joined = extractTextFromBlocks(value);
      if (joined !== undefined && Buffer.byteLength(joined, 'utf8') > maxBytes) {
        return capAgyToolOutputText(joined, maxBytes);
      }
    }
    let changed = false;
    const next = value.map((item) => {
      const capped = capOversizedValue(item, maxBytes, collapseTextBlocks, depth + 1);
      if (capped !== item) changed = true;
      return capped;
    });
    return changed ? next : value;
  }
  const rec = asObj(value);
  if (!rec) return value;
  let cloned: Record<string, unknown> | null = null;
  for (const [key, val] of Object.entries(rec)) {
    const capped = capOversizedValue(val, maxBytes, collapseTextBlocks, depth + 1);
    if (capped !== val) {
      if (!cloned) cloned = { ...rec };
      cloned[key] = capped;
    }
  }
  return cloned ?? value;
}

// Bound the entire raw diagnostic, including many small fields and deep containers.
// Discard oversized native strings whole so a subsequent literal scrub cannot miss
// a credential split across a truncation boundary.
export function capWireValue(value: unknown, native = false): unknown {
  let remaining = AGY_TOOL_OUTPUT_MAX_BYTES;
  const visit = (v: unknown, depth: number): unknown => {
    if (typeof v === 'string') {
      const budget = Math.max(0, remaining - 2);
      let text = native && (v.length > budget || Buffer.byteLength(v) > budget)
        ? '[TRUNCATED]'
        : capOversizedValue(v, budget, false) as string;
      let size = Buffer.byteLength(JSON.stringify(text));
      if (size > remaining) {
        // JSON escaping can expand each input byte to six output bytes.
        text = native ? '[TRUNCATED]' : capAgyToolOutputText(v, Math.floor(budget / 6));
        size = Buffer.byteLength(JSON.stringify(text));
      }
      remaining -= size;
      return text;
    }
    if (!v || typeof v !== 'object') {
      remaining -= typeof v === 'number' ? 24 : 5;
      return v;
    }
    if (depth >= 8) { remaining -= 13; return '[TRUNCATED]'; }
    remaining -= 2;
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      for (const item of v) {
        if (remaining < 26) break;
        remaining--;
        out.push(visit(item, depth + 1));
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const key in v) {
      if (!Object.hasOwn(v, key)) continue;
      if (key.length > remaining) break;
      const cost = Buffer.byteLength(JSON.stringify(key)) + 2;
      if (remaining < cost + 24) break;
      remaining -= cost;
      Object.defineProperty(out, key, {
        value: visit((v as Record<string, unknown>)[key], depth + 1),
        enumerable: true, writable: true, configurable: true,
      });
    }
    return out;
  };
  return visit(value, 0);
}

export function capRawToolInput(input: unknown): unknown {
  return capOversizedValue(input, AGY_TOOL_INPUT_MAX_BYTES, false);
}

export function normalizeToolInput(
  input: unknown, toolName?: string, capRaw: (value: unknown) => unknown = capRawToolInput,
): NormalizedToolInput | undefined {
  if (input === undefined) return undefined;
  const toolKey = (toolName?.trim() ?? '').slice((toolName?.trim() ?? '').lastIndexOf(':') + 1).trim().toLowerCase();
  const isUserPost = (s: string | undefined) => Boolean(s && !AGY_NON_CMD_TOOLS.has(toolKey) && AGY_USER_POST_RE.test(s));
  let rec = asObj(input);
  if (!rec && typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try { rec = asObj(JSON.parse(trimmed)); } catch { /* plain string input */ }
    }
    if (!rec) {
      const summary = isUserPost(input) ? 'ctx post --to user' : compactOneLineSummary(input, AGY_TOOL_INPUT_SUMMARY_MAX_CHARS);
      return { raw: capRaw(input), ...(summary ? { summary } : {}) };
    }
  }
  if (!rec) return { raw: capRaw(input) };
  const rawCommand = nonEmpty(rec.CommandLine) ?? nonEmpty(rec.command) ?? nonEmpty(rec.command_line) ?? nonEmpty(rec.commandLine) ?? nonEmpty(rec.cmd) ?? undefined;
  const rawCwd = nonEmpty(rec.cwd) ?? nonEmpty(rec.Cwd) ?? nonEmpty(rec.WorkingDirectory) ?? nonEmpty(rec.working_dir) ?? nonEmpty(rec.workingDir) ?? undefined;
  const rawFilePath = nonEmpty(rec.file_path) ?? nonEmpty(rec.filePath) ?? nonEmpty(rec.path) ?? nonEmpty(rec.Path) ?? nonEmpty(rec.TargetFile) ?? nonEmpty(rec.AbsolutePath) ?? undefined;
  const hasReplacement = rec.Replacement !== undefined || rec.ReplacementContent !== undefined;
  const rawOldString = typeof rec.old_string === 'string' ? rec.old_string
    : typeof rec.oldString === 'string' ? rec.oldString
    : hasReplacement && typeof rec.Target === 'string' ? rec.Target
    : hasReplacement && typeof rec.TargetContent === 'string' ? rec.TargetContent : undefined;
  const rawNewString = typeof rec.new_string === 'string' ? rec.new_string
    : typeof rec.newString === 'string' ? rec.newString
    : typeof rec.Replacement === 'string' ? rec.Replacement
    : typeof rec.ReplacementContent === 'string' ? rec.ReplacementContent : undefined;
  const rawToolSummary = nonEmpty(rec.toolSummary) ?? nonEmpty(rec.tool_summary) ?? undefined;
  const summarySrc = rawToolSummary ?? rawCommand ?? rawFilePath ?? nonEmpty(rec.query) ?? nonEmpty(rec.Query) ?? nonEmpty(rec.pattern) ?? nonEmpty(rec.Pattern) ?? nonEmpty(rec.SearchPath) ?? undefined;
  const summary = isUserPost(rawCommand) ? 'ctx post --to user' : (summarySrc ? compactOneLineSummary(summarySrc, AGY_TOOL_INPUT_SUMMARY_MAX_CHARS) : undefined);
  const command = rawCommand !== undefined ? capAgyToolOutputText(rawCommand, AGY_TOOL_INPUT_MAX_BYTES) : undefined;
  const cwd = rawCwd !== undefined ? capAgyToolOutputText(rawCwd, AGY_TOOL_INPUT_MAX_BYTES) : undefined;
  const filePath = rawFilePath !== undefined ? capAgyToolOutputText(rawFilePath, AGY_TOOL_INPUT_MAX_BYTES) : undefined;
  const oldString = rawOldString !== undefined ? capAgyToolOutputText(rawOldString, AGY_TOOL_INPUT_MAX_BYTES) : undefined;
  const newString = rawNewString !== undefined ? capAgyToolOutputText(rawNewString, AGY_TOOL_INPUT_MAX_BYTES) : undefined;
  return {
    raw: capRaw(input),
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    ...(filePath ? { filePath } : {}),
    ...(oldString !== undefined ? { oldString } : {}),
    ...(newString !== undefined ? { newString } : {}),
    ...(summary ? { summary } : {}),
  };
}

export function normalizeToolOutput(output: unknown, isError: boolean): NormalizedToolOutput {
  const rec = asObj(output);
  const rawStdout = typeof output === 'string' ? output
    : Array.isArray(output) ? extractTextFromBlocks(output)
    : rec && typeof rec.stdout === 'string' ? rec.stdout
    : rec && typeof rec.combinedOutput === 'string' ? rec.combinedOutput
    : rec && typeof rec.combined_output === 'string' ? rec.combined_output
    : rec && typeof rec.output === 'string' ? rec.output
    : rec && typeof rec.text === 'string' ? rec.text
    : rec && typeof rec.content === 'string' ? rec.content
    : rec ? extractTextFromBlocks(rec.content) : undefined;
  const rawStderr = rec && typeof rec.stderr === 'string' ? rec.stderr : undefined;
  const exitCode = rec && typeof rec.exitCode === 'number' ? rec.exitCode : rec && typeof rec.exit_code === 'number' ? rec.exit_code : undefined;
  const stdout = rawStdout !== undefined ? capAgyToolOutputText(rawStdout) : undefined;
  const stderr = rawStderr !== undefined ? capAgyToolOutputText(rawStderr) : undefined;
  const summarySrc = rawStdout?.trim() ? rawStdout : (rawStderr ?? '');
  const summary = compactOneLineSummary(summarySrc, AGY_TOOL_OUTPUT_SUMMARY_MAX_CHARS);
  return {
    raw: capOversizedValue(output, AGY_TOOL_OUTPUT_MAX_BYTES, true), isError,
    ...(stdout !== undefined ? { stdout } : {}),
    ...(stderr !== undefined ? { stderr } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(summary ? { summary } : {}),
  };
}

function classifyWireError(obj: Record<string, unknown>, nowMs: number, fallbackMsg?: string): ClassifiedFailure {
  return classifyStreamJsonWireError(obj, nowMs, {
    fallbackMsg,
    includeErrorsArray: true,
    mapSessionNotFoundRpc: true,
    preserveAccountFatalType: true,
  });
}

export interface ParseAgyStreamLineOptions { readonly nowMs?: number; readonly contextWindow?: number; }
export interface AgyParsedLineResult extends StreamJsonParsedLine {
  readonly usageScope?: 'step' | 'result';
  readonly explicitContextTokens?: boolean;
  readonly explicitTotalTokens?: boolean;
  readonly subsetThinking?: boolean;
}

/** Pure object parser normalizing decoded agy & Claude-style stream-json frames into RuntimeEventBody[]. */
export function parseAgyStreamObject(obj: Record<string, unknown>, opts: ParseAgyStreamLineOptions = {}): AgyParsedLineResult {
  const nowMs = opts.nowMs ?? Date.now();

  const kind = typeof obj.type === 'string' ? obj.type : '';
  const evKind = typeof obj.event === 'string' ? obj.event : '';
  const events: RuntimeEventBody[] = [];
  let externalSessionId: string | undefined;
  let usageScope: 'step' | 'result' | undefined;
  let explicitContextTokens: boolean | undefined;
  let explicitTotalTokens: boolean | undefined;
  let subsetThinking: boolean | undefined;
  let failure: ClassifiedFailure | undefined;

  const pushUsage = (rawUsage: unknown, scope: 'step' | 'result', extraCost?: unknown, src?: Record<string, unknown>) => {
    const rawUsageObj = asObj(rawUsage);
    const explicitKind =
      rawUsageObj &&
      (rawUsageObj.usageKind === 'step' ||
        rawUsageObj.usageKind === 'turn_total' ||
        rawUsageObj.usageKind === 'cumulative_session')
        ? rawUsageObj.usageKind
        : undefined;
    const usageKind: UsageKind = explicitKind ?? (scope === 'step' ? 'step' : 'turn_total');
    const usage = normalizeAgyUsage(rawUsage, extraCost, { usageKind });
    if (!usage) return;
    usageScope = scope;
    const hasExplicitCtx =
      rawUsageObj !== null && nonNegNum(rawUsageObj.context_tokens ?? rawUsageObj.contextTokens) !== undefined;
    if (hasExplicitCtx) explicitContextTokens = true;
    else if (explicitContextTokens === undefined) explicitContextTokens = false;
    const hasExplicitTotal =
      rawUsageObj !== null && nonNegNum(rawUsageObj.total_tokens ?? rawUsageObj.totalTokens) !== undefined;
    if (hasExplicitTotal) explicitTotalTokens = true;
    else if (explicitTotalTokens === undefined) explicitTotalTokens = false;
    if (rawUsageObj !== null) {
      const outDetails = asObj(rawUsageObj.output_tokens_details ?? rawUsageObj.completion_tokens_details);
      const rawOut = nonNegNum(
        rawUsageObj.output_tokens ??
          rawUsageObj.outputTokens ??
          rawUsageObj.completion_tokens ??
          rawUsageObj.completionTokens ??
          rawUsageObj.candidates_token_count,
      );
      const rawAdditiveThink = nonNegNum(
        rawUsageObj.thinking_tokens ??
          rawUsageObj.thinkingTokens ??
          rawUsageObj.thought_tokens ??
          rawUsageObj.thoughtTokens,
      );
      const rawSubsetReasoning = nonNegNum(
        outDetails?.reasoning_tokens ??
          outDetails?.reasoningTokens ??
          rawUsageObj.reasoning_tokens ??
          rawUsageObj.reasoningTokens,
      );
      if (
        rawSubsetReasoning !== undefined &&
        rawAdditiveThink === undefined &&
        (rawOut === undefined || rawSubsetReasoning <= rawOut)
      ) {
        subsetThinking = true;
      } else if (subsetThinking === undefined) {
        subsetThinking = false;
      }
    }
    const contextWindow = nonNegNum(src?.context_window ?? src?.contextWindow ?? obj.context_window ?? obj.contextWindow) ?? opts.contextWindow;
    events.push({
      type: 'usage_updated', usage, usageKind,
      ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
    });
  };
  const pushConfig = (src: Record<string, unknown>) => {
    const model = nonEmpty(src.model), effort = nonEmpty(src.effort), mode = nonEmpty(src.mode);
    if (model || effort || mode) {
      events.push({ type: 'config_updated', ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(mode ? { mode } : {}), agentInitiated: false });
    }
  };
  const pushToolStart = (callId: string, toolName: string, rawInput: unknown) => {
    const input = normalizeToolInput(rawInput, toolName);
    events.push({ type: 'tool_started', callId, toolName, writing: WRITING_TOOL_RE.test(toolName), ...(input ? { input } : {}) });
  };
  const pushToolEnd = (callId: string, toolName: string | undefined, rawOut: unknown, isError: boolean) => {
    events.push({ type: 'tool_ended', callId, ...(toolName ? { toolName } : {}), output: normalizeToolOutput(rawOut, isError) });
  };
  const pushResultEnd = (src: Record<string, unknown>, text: string | undefined) => {
    const stop = typeof src.stop_reason === 'string' ? src.stop_reason.trim().toLowerCase() : '';
    const finishedReason =
      typeof src.finished_reason === 'string'
        ? src.finished_reason.trim().toLowerCase()
        : typeof src.finishedReason === 'string'
          ? src.finishedReason.trim().toLowerCase()
          : typeof src.finish_reason === 'string'
            ? src.finish_reason.trim().toLowerCase()
            : typeof src.finishReason === 'string'
              ? src.finishReason.trim().toLowerCase()
              : '';
    const hasStructuredError = asObj(src.error) !== null;
    const hasErrorsArray = Array.isArray(src.errors) && src.errors.length > 0;
    const resultHttpStatus = extractStreamJsonHttpStatus(src, asObj(src.error), extractStreamJsonErrorsArray(src.errors).httpStatus);
    const statusStr = typeof src.status === 'string' ? src.status.trim().toLowerCase() : '';
    if (
      src.cancelled === true ||
      stop === 'cancelled' ||
      stop === 'canceled' ||
      stop === 'aborted' ||
      stop === 'interrupted' ||
      finishedReason === 'interrupted' ||
      finishedReason === 'cancelled' ||
      finishedReason === 'canceled' ||
      finishedReason === 'aborted'
    ) {
      events.push({ type: 'turn_ended', outcome: 'cancelled', ...(text !== undefined ? { finalText: text } : {}) });
    } else if (
      (typeof src.error === 'string' && src.error.trim().length > 0) ||
      hasStructuredError ||
      hasErrorsArray ||
      src.is_error === true ||
      src.isError === true ||
      (resultHttpStatus !== undefined && resultHttpStatus >= 400) ||
      statusStr === 'error' ||
      statusStr === 'failed'
    ) {
      failure = classifyWireError(src, nowMs, text);
      events.push({ type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure });
    } else {
      const standaloneQuota = !hasPositiveUsageTokens(src.usage ?? src.stats)
        ? extractAgyStandaloneQuotaFailure(text, nowMs)
        : null;
      if (standaloneQuota) {
        failure = standaloneQuota;
        events.push({ type: 'turn_ended', outcome: 'failed', failure: standaloneQuota });
      } else {
        events.push({ type: 'turn_ended', outcome: 'completed', ...(text !== undefined ? { finalText: text } : {}) });
      }
    }
  };
  const pack = (frameType: string): AgyParsedLineResult => ({
    frameType, native: obj, events,
    ...(externalSessionId ? { externalSessionId } : {}),
    ...(usageScope ? { usageScope } : {}),
    ...(explicitContextTokens !== undefined ? { explicitContextTokens } : {}),
    ...(explicitTotalTokens !== undefined ? { explicitTotalTokens } : {}),
    ...(subsetThinking !== undefined ? { subsetThinking } : {}),
    ...(failure ? { failure } : {}),
  });

  if (evKind === 'init') {
    const initObj = asObj(obj.init);
    const sid = extractSessionId(obj) ?? (initObj ? extractSessionId(initObj) : null);
    if (sid) { externalSessionId = sid; events.push({ type: 'session_opened', externalSessionId: sid, resumed: Boolean(obj.resumed ?? initObj?.resumed) }); }
    pushConfig(initObj ?? obj);
    return { ...pack('agy/init'), sessionReady: true };
  }

  if (evKind === 'step_update') {
    const su = asObj(obj.step_update);
    if (!su) return pack('agy/step_update');
    const sid = extractSessionId(su) ?? extractSessionId(obj);
    if (sid) { externalSessionId = sid; events.push({ type: 'session_opened', externalSessionId: sid, resumed: Boolean(su.resumed ?? obj.resumed) }); }
    const st = typeof su.step_type === 'string' ? su.step_type : '';
    const state = typeof su.state === 'string' ? su.state.toUpperCase() : '';
    const isActiveState = state === 'RUNNING' || state === 'GENERATING' || state === 'IN_PROGRESS';
    if (st === 'thinking' || st === 'thought' || st === 'reasoning') {
      const t =
        typeof su.text_delta === 'string' && su.text_delta.length > 0
          ? su.text_delta
          : typeof su.thinking === 'string' && su.thinking.length > 0
            ? su.thinking
            : typeof su.text === 'string' && su.text.length > 0
              ? su.text
              : null;
      if (t !== null) events.push({ type: 'thinking_delta', text: t });
      else if (isActiveState) events.push({ type: 'thinking_delta', text: '' });
    } else if (st === 'agent_response') {
      if (typeof su.text_delta === 'string' && su.text_delta) events.push({ type: 'text_delta', text: su.text_delta });
      else if (isActiveState && !su.usage) events.push({ type: 'thinking_delta', text: '' });
    } else if (st === 'tool' || st === 'tool_call' || st === 'tool_use' || st === 'tool_result') {
      const info = asObj(su.tool_info);
      const name = nonEmpty(su.tool_name) ?? nonEmpty(info?.name) ?? nonEmpty(su.name);
      const params = info?.parameters ?? su.input ?? su.args ?? su.arguments;
      const cid = nonEmpty(su.call_id) ?? nonEmpty(su.tool_use_id) ?? nonEmpty(su.id)
        ?? (typeof su.step_index === 'number' ? `step:${su.step_index}` : st === 'tool' ? 'step:0' : 'tool:0');
      const failed = state === 'ERROR' || state === 'FAILED';
      if (st === 'tool_result' || state === 'DONE' || state === 'COMPLETED' || failed) {
        pushToolEnd(cid, name ?? (st === 'tool' ? 'tool' : undefined), info?.output ?? su.output ?? su.result ?? su.content,
          failed || Boolean(su.is_error ?? su.isError ?? info?.is_error ?? info?.isError));
      } else if (st === 'tool' || name || params !== undefined) {
        pushToolStart(cid, name ?? 'tool', params);
      } else if (isActiveState) {
        events.push({ type: 'tool_updated', callId: cid, progress: state.toLowerCase() });
      }
    }
    pushUsage(su.usage, 'step', undefined, su);
    return {
      ...pack(`agy/step_update:${st || 'unknown'}`),
      ...(st === 'user_input' ? { promptAccepted: true } : {}),
    };
  }

  if (evKind === 'result') {
    const res = asObj(obj.result);
    if (!res) return pack('agy/result');
    const sid = extractSessionId(res) ?? extractSessionId(obj);
    if (sid) { externalSessionId = sid; events.push({ type: 'session_opened', externalSessionId: sid, resumed: Boolean(res.resumed ?? obj.resumed) }); }
    pushUsage(res.usage, 'result', res.total_cost_usd ?? obj.total_cost_usd, res);
    pushResultEnd(res, typeof res.response === 'string' ? res.response : undefined);
    return pack('agy/result');
  }

  const sid = extractSessionId(obj);
  if (sid && (kind === 'system' || kind === 'init' || kind === 'session' || kind === 'result' || kind === 'final_text')) {
    externalSessionId = sid;
    events.push({ type: 'session_opened', externalSessionId: sid, resumed: Boolean(obj.resumed) });
  }
  if (kind === 'session' || kind === 'init' || kind === 'system') {
    pushConfig(obj);
    return { ...pack(`agy/${kind}`), sessionReady: true };
  }

  if (kind === 'thinking' || kind === 'thinking_delta') {
    const t = typeof obj.thinking === 'string' ? obj.thinking : typeof obj.text === 'string' ? obj.text : typeof obj.delta === 'string' ? obj.delta : '';
    if (t) events.push({ type: 'thinking_delta', text: t });
  } else if (kind === 'content_block_start') {
    const cb = asObj(obj.content_block);
    if (cb?.type === 'tool_use') pushToolStart(nonEmpty(cb.id) ?? 'tool:0', nonEmpty(cb.name) ?? 'tool', cb.input);
    else if (cb?.type === 'thinking' || cb?.type === 'reasoning') {
      const t = typeof cb.thinking === 'string' ? cb.thinking : typeof cb.text === 'string' ? cb.text : '';
      if (t.length > 0) events.push({ type: 'thinking_delta', text: t });
    } else if (cb?.type === 'text' && typeof cb.text === 'string' && cb.text.length > 0) {
      events.push({ type: 'text_delta', text: cb.text });
    }
  } else if (kind === 'content_block_delta') {
    pushContentBlockDeltaEvents(obj.delta, events);
  } else if (kind === 'text_delta' || kind === 'delta' || kind === 'agent_message_chunk' || kind === 'text') {
    const t = typeof obj.text === 'string' ? obj.text : typeof obj.delta === 'string' ? obj.delta : '';
    if (t) events.push({ type: 'text_delta', text: t });
  } else if (kind === 'assistant') {
    const msg = asObj(obj.message);
    if (msg) {
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          const rec = asObj(b);
          if (!rec) continue;
          if (rec.type === 'thinking') { const t = typeof rec.thinking === 'string' ? rec.thinking : typeof rec.text === 'string' ? rec.text : ''; if (t) events.push({ type: 'thinking_delta', text: t }); }
          else if (rec.type === 'text' && typeof rec.text === 'string' && rec.text) events.push({ type: 'text_delta', text: rec.text });
          else if (rec.type === 'tool_use' && typeof rec.name === 'string') pushToolStart(nonEmpty(rec.id) ?? 'tool:0', rec.name, rec.input);
        }
      } else if (typeof msg.content === 'string' && msg.content) events.push({ type: 'text_delta', text: msg.content });
      pushUsage(msg.usage ?? obj.usage, 'step', undefined, msg);
    }
  } else if (kind === 'user') {
    const msg = asObj(obj.message);
    if (msg && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        const rec = asObj(b);
        if (rec?.type === 'tool_result') pushToolEnd(nonEmpty(rec.tool_use_id) ?? nonEmpty(rec.call_id) ?? 'tool:0', nonEmpty(rec.name) ?? undefined, rec.content ?? rec.output, Boolean(rec.is_error ?? rec.isError));
      }
    }
  } else if (kind === 'tool_use' || kind === 'tool_call') {
    pushToolStart(nonEmpty(obj.id) ?? nonEmpty(obj.call_id) ?? 'tool:0', nonEmpty(obj.name) ?? nonEmpty(obj.tool) ?? 'tool', obj.input ?? obj.arguments ?? obj.args);
  } else if (kind === 'tool_result') {
    pushToolEnd(nonEmpty(obj.tool_use_id) ?? nonEmpty(obj.call_id) ?? nonEmpty(obj.id) ?? 'tool:0', nonEmpty(obj.name) ?? nonEmpty(obj.tool) ?? undefined, obj.output ?? obj.content ?? obj.result, Boolean(obj.is_error ?? obj.isError));
  } else if (kind === 'usage' || kind === 'message_delta') {
    pushUsage(obj.usage ?? obj, 'step');
  } else if (kind === 'result' || kind === 'final_text') {
    const text = typeof obj.result === 'string' ? obj.result : typeof obj.text === 'string' ? obj.text : undefined;
    pushUsage(obj.usage ?? obj.stats, 'result', obj.total_cost_usd ?? obj.cost_usd);
    pushResultEnd(obj, text);
  } else if (kind === 'error' || kind === 'account_fatal') {
    failure = classifyWireError(obj, nowMs);
    events.push({ type: 'turn_ended', outcome: failure.kind === 'cancelled' ? 'cancelled' : 'failed', failure });
  }
  return pack(kind ? `agy/${kind}` : 'agy/json');
}

/** Pure NDJSON line parser normalizing agy & Claude-style stream-json frames into RuntimeEventBody[]. */
export function parseAgyStreamLine(line: string, opts: ParseAgyStreamLineOptions = {}): AgyParsedLineResult {
  const decoded = parseStreamJsonObjectLine(line, 'agy');
  if (!decoded.ok) return decoded.result;
  return parseAgyStreamObject(decoded.obj, opts);
}

function createTurnLineAdapter(contextWindow?: number): StreamJsonLineAdapter {
  let announcedSid: string | null = null;
  const toolNames = new Map<string, string>();
  let sawStepUsage = false;
  let latestStepContextTokens: number | undefined;
  const stepSum = { in: 0, out: 0, think: 0, subsetThink: 0, additiveThink: 0, cr: 0, cw: 0, cost: 0 };
  let cycleHasStepUsage = false;
  let cycleHasThinking = false;
  let cycleText = '';
  let cycleTextOverflowed = false;
  const resetPostToolCycle = (): void => {
    cycleHasStepUsage = false;
    cycleHasThinking = false;
    cycleText = '';
    cycleTextOverflowed = false;
  };

  return {
    parseLine(line: string, nowMs: number): StreamJsonParsedLine {
      const parsed = parseAgyStreamLine(line, { nowMs, contextWindow });
      const events: RuntimeEventBody[] = [];
      let overrideFailure: ClassifiedFailure | undefined;
      for (const ev of parsed.events) {
        if (ev.type === 'session_opened') {
          if (announcedSid === ev.externalSessionId && !ev.resumed) continue;
          announcedSid = ev.externalSessionId; events.push(ev);
        } else if (ev.type === 'text_delta' || ev.type === 'thinking_delta') {
          // Empty keepalive thinking_delta frames are non-activity heartbeats; never synthesize context from them.
          if (ev.type === 'thinking_delta') {
            if (ev.text.length > 0) cycleHasThinking = true;
          } else if (!cycleTextOverflowed) {
            if (cycleText.length + ev.text.length <= 512) cycleText += ev.text;
            else cycleTextOverflowed = true;
          }
          events.push(ev);
        } else if (ev.type === 'tool_started') {
          resetPostToolCycle();
          toolNames.set(ev.callId, ev.toolName); events.push(ev);
        } else if (ev.type === 'tool_ended') {
          resetPostToolCycle();
          const name = ev.toolName && ev.toolName !== 'tool' ? ev.toolName : (toolNames.get(ev.callId) ?? ev.toolName);
          events.push(name ? { ...ev, toolName: name } : ev);
        } else if (ev.type === 'usage_updated') {
          const u = ev.usage;
          if (parsed.usageScope === 'result') {
            // agy CLI `result` frames report cumulative session totals across resumed turns.
            // Always emit `usageKind: 'cumulative_session'` so fold-state replaces rather than
            // re-adding cumulative totals on warm-reused sessions (preventing O(N^2) inflation
            // and 0-step user_abort cumulative leaks), and NEVER expose synthesized multi-step
            // sums as instantaneous contextTokens without step usage or explicit context_tokens.
            const explicitResultCtx =
              parsed.explicitContextTokens && u.contextTokens !== undefined && Number.isFinite(u.contextTokens) && u.contextTokens > 0
                ? Math.floor(u.contextTokens)
                : undefined;
            const effectiveContext =
              sawStepUsage && latestStepContextTokens !== undefined && latestStepContextTokens > 0
                ? Math.floor(latestStepContextTokens)
                : explicitResultCtx;
            const backfilledInput = sawStepUsage && u.inputTokens === 0 && stepSum.in > 0;
            const backfilledOutput = sawStepUsage && u.outputTokens === 0 && stepSum.out > 0;
            const backfilledThinking = u.thinkingTokens === undefined && sawStepUsage && stepSum.think > 0;
            const backfilledCacheRead = u.cacheReadTokens === undefined && sawStepUsage && stepSum.cr > 0;
            const backfilledCacheWrite = u.cacheWriteTokens === undefined && sawStepUsage && stepSum.cw > 0;
            const inputTokens = backfilledInput ? stepSum.in : u.inputTokens;
            const outputTokens = backfilledOutput ? stepSum.out : u.outputTokens;
            const thinkingTokens = backfilledThinking ? stepSum.think : u.thinkingTokens;
            const cacheReadTokens = backfilledCacheRead ? stepSum.cr : u.cacheReadTokens;
            const cacheWriteTokens = backfilledCacheWrite ? stepSum.cw : u.cacheWriteTokens;
            const costCents =
              u.costCents !== undefined
                ? u.costCents
                : (sawStepUsage && stepSum.cost > 0 ? stepSum.cost : undefined);
            const isSubsetResult =
              u.contextTokens !== undefined &&
              inputTokens > 0 &&
              (cacheReadTokens ?? 0) > 0 &&
              u.contextTokens <= inputTokens + (cacheWriteTokens ?? 0);
            const baseIn = isSubsetResult
              ? Math.max(inputTokens, cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
              : inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
            const backfilledNonThinkingToken =
              backfilledInput || backfilledOutput || backfilledCacheRead || backfilledCacheWrite;
            const backfilledOnlySubsetThinking =
              backfilledThinking && stepSum.subsetThink > 0 && stepSum.additiveThink === 0;
            const isSubsetThinking =
              (thinkingTokens ?? 0) > 0 &&
              (backfilledOnlySubsetThinking ||
                (!backfilledOutput &&
                  !backfilledThinking &&
                  u.totalTokens !== undefined &&
                  u.totalTokens <= baseIn + outputTokens) ||
                (backfilledThinking &&
                  !backfilledNonThinkingToken &&
                  parsed.explicitTotalTokens === true &&
                  u.totalTokens !== undefined &&
                  u.totalTokens <= baseIn + outputTokens));
            const preserveAuthoritativeTotal =
              u.totalTokens !== undefined &&
              !backfilledNonThinkingToken &&
              (!backfilledThinking || isSubsetThinking || parsed.explicitTotalTokens === true);
            const extraThinkingForTotal = isSubsetThinking
              ? 0
              : backfilledThinking
                ? stepSum.additiveThink
                : (thinkingTokens ?? 0);
            const totalTokens = preserveAuthoritativeTotal
              ? u.totalTokens
              : baseIn + outputTokens + extraThinkingForTotal;
            const { contextTokens: _ignoredEvCtx, ...evBase } = ev;
            events.push({
              ...evBase,
              usageKind: 'cumulative_session',
              ...(effectiveContext !== undefined ? { contextTokens: effectiveContext } : {}),
              usage: {
                inputTokens,
                outputTokens,
                totalTokens,
                usageKind: 'cumulative_session',
                ...(u.costOnly ? { costOnly: true as const } : {}),
                ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
                ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
                ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
                ...(effectiveContext !== undefined ? { contextTokens: effectiveContext } : {}),
                ...(costCents !== undefined ? { costCents } : {}),
              },
            });
          } else {
            if (parsed.usageScope === 'step') {
              sawStepUsage = true;
              if (
                u.inputTokens > 0 ||
                u.outputTokens > 0 ||
                (u.thinkingTokens ?? 0) > 0 ||
                (u.cacheReadTokens ?? 0) > 0 ||
                (u.cacheWriteTokens ?? 0) > 0 ||
                (u.totalTokens ?? 0) > 0
              ) {
                cycleHasStepUsage = true;
              }
              const stepCtx = ev.contextTokens ?? u.contextTokens;
              if (stepCtx !== undefined && Number.isFinite(stepCtx) && stepCtx > 0) {
                latestStepContextTokens = Math.floor(stepCtx);
              }
            }
            const stepIsSubsetCache =
              u.contextTokens !== undefined &&
              u.inputTokens > 0 &&
              (u.cacheReadTokens ?? 0) > 0 &&
              u.contextTokens <= u.inputTokens + (u.cacheWriteTokens ?? 0);
            const stepBaseIn = stepIsSubsetCache
              ? Math.max(u.inputTokens, u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
              : u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
            const stepThinkVal = u.thinkingTokens ?? 0;
            const stepIsSubsetThinking =
              stepThinkVal > 0 &&
              (parsed.subsetThinking === true ||
                (u.totalTokens !== undefined && u.totalTokens <= stepBaseIn + u.outputTokens));
            stepSum.in += u.inputTokens;
            stepSum.out += u.outputTokens;
            stepSum.think += stepThinkVal;
            if (stepThinkVal > 0) {
              if (stepIsSubsetThinking) stepSum.subsetThink += stepThinkVal;
              else stepSum.additiveThink += stepThinkVal;
            }
            stepSum.cr += u.cacheReadTokens ?? 0;
            stepSum.cw += u.cacheWriteTokens ?? 0;
            stepSum.cost = Math.round((stepSum.cost + (u.costCents ?? 0)) * 1e6) / 1e6;
            events.push(ev);
          }
        } else if (ev.type === 'turn_ended' && ev.outcome === 'completed' && !cycleHasStepUsage && !cycleHasThinking) {
          const candidateText = !cycleTextOverflowed && cycleText.length > 0 ? cycleText : ev.finalText;
          const quotaFailure = extractAgyStandaloneQuotaFailure(candidateText, nowMs);
          if (quotaFailure) {
            overrideFailure = quotaFailure;
            events.push({ type: 'turn_ended', outcome: 'failed', failure: quotaFailure });
          } else {
            events.push(ev);
          }
        } else { events.push(ev); }
      }
      return { ...parsed, events, ...(overrideFailure ? { failure: overrideFailure } : {}) };
    },
  };
}

export type AgyStreamJsonDriverOptions = StreamJsonCliDriverOptions;

export const AGY_STREAM_JSON_CAPABILITIES: HarnessCapabilities = {
  transport: 'stdio', supportsResume: true, supportsFork: false, supportsSteer: 'cancel_resend',
  supportsInteractiveApprovals: false, supportsUserQuestions: false, supportsArtifacts: true,
  supportsLiveModelSwitch: false, supportsLiveEffortSwitch: false, supportsLivePermissionSwitch: false,
  supportsNativeSandbox: false, supportsPersistentSession: true, spawnsLazilyOnPrompt: true,
  supportsPostEndEarlyCutoff: true,
  attribution: 'none', queue: { durable: false },
  refusedOptions: {
    fork: 'agy stream-json does not support native session forking',
    systemPrompt: 'agy stream-json does not accept a separate systemPrompt flag',
    appendSystemPrompt: 'agy stream-json does not accept appendSystemPrompt',
    mcpServers: 'agy stream-json manages MCP servers via isolated HOME configuration',
    mcpServerCredentials: 'agy stream-json does not accept inline MCP credentials',
    disallowedTools: 'agy stream-json does not support disallowedTools flag',
    additionalDirectories: 'agy stream-json does not support additionalDirectories flag',
    outputSchema: 'agy stream-json does not support structured outputSchema',
    maxTokens: 'agy stream-json does not support maxTokens flag',
    nativePermissions: 'agy stream-json does not support interactive permission prompts',
    userQuestions: 'agy stream-json does not support interactive user questions',
    // Verified against agy 1.5.25 (`printmode.StreamInputUserMessage.PromptText` rejects non-"text" blocks
    // and `runTurn` passes nil media); native agy image input runs over ACP (`oar-agy`).
    images: 'agy stream-json stdin frame accepts text prompts only',
  },
  resumeSemantics: { model: 'next_turn', cwdEnforced: true },
};

export class AgyStreamJsonDriver extends StreamJsonCliDriverBase {
  constructor(opts: AgyStreamJsonDriverOptions = {}) {
    const persistentStdin = opts.persistentStdin !== false;
    const capabilities: HarnessCapabilities = persistentStdin
      ? AGY_STREAM_JSON_CAPABILITIES
      : {
          ...AGY_STREAM_JSON_CAPABILITIES,
          supportsPersistentSession: false,
          spawnsPerTurn: true,
          spawnsLazilyOnPrompt: true,
        };
    super(
      {
        defaultId: 'agy-stream-json',
        continuationKey: 'agy',
        defaultBin: 'agy',
        binEnvVars: ['LEAF_AGY_BIN', 'LEAF_DELEGATE_AGY_BIN'],
        capabilities,
        persistentStdin,
        requireTerminalResultFrame: true,
        maxStdinPayloadBytes: AGY_MAX_STDIN_FRAME_BYTES,
      },
      opts,
    );
  }

  matchesModel(model: string): boolean {
    const lower = model.trim().toLowerCase();
    return lower === 'agy-stream-json' || lower.startsWith('agy-stream-json/');
  }

  normalizeModel(model: string): string {
    return normalizeAgyModelName(model) ?? '';
  }

  protected override async afterPrepareEnv(
    preparedEnv: PreparedStreamJsonDriverEnv,
    options: HarnessOpenOptions,
  ): Promise<void> {
    if (
      options.agyProfileDir ||
      options.homeIsolation?.mode === 'inherit' ||
      options.homeIsolation?.applyAgyIsolationConfig === false
    ) {
      return;
    }
    const candidateHome =
      preparedEnv.seededHome && preparedEnv.seededHome.mode !== 'inherit'
        ? preparedEnv.seededHome.homeDir
        : (() => {
            const explicitHome = nonEmpty(options.env?.HOME);
            const baseHome = nonEmpty(this.opts.defaultEnv?.HOME ?? process.env.HOME);
            return explicitHome && explicitHome !== baseHome ? explicitHome : null;
          })();
    if (!candidateHome) return;
    await ensureAgyIsolatedHomeConfig(candidateHome, {
      baseEnv: this.opts.defaultEnv ?? process.env,
      bestEffort: true,
    });
  }

  protected buildTurnArgs(ctx: StreamJsonTurnContext, options: HarnessOpenOptions): string[] {
    const rawExtra = options.extraArgs ?? [];
    const hasDisableSlashFlag = (tokens: readonly string[]): boolean => {
      for (const arg of tokens) {
        if (arg === '--') break;
        if (arg === '--disable-slash-commands' || arg.startsWith('--disable-slash-commands=')) {
          return true;
        }
      }
      return false;
    };
    const hasDisableSlash = hasDisableSlashFlag(this.baseArgs) || hasDisableSlashFlag(rawExtra);
    const extraArgs = hasDisableSlash ? rawExtra : ['--disable-slash-commands', ...rawExtra];
    return withAgyProfileArgs(buildAgyCliArgs({
      resumeSessionId: ctx.externalSessionId ?? options.sessionId,
      model: options.model,
      effort: options.effort,
      sandboxMode: options.sandboxMode,
      permissionMode: options.permissionMode,
      interactionMode: options.interactionMode,
      extraArgs,
    }), options.agyProfileDir);
  }

  protected override formatStdinPayload(text: string): string {
    return formatAgyStreamJsonInput(text);
  }

  protected createLineAdapter(): StreamJsonLineAdapter {
    return createTurnLineAdapter(this.opts.contextWindow);
  }
}

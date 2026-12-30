import type { NormalizedToolInput, NormalizedToolOutput, UsageKind, UsageSnapshot } from '../../contracts/records.ts';
import { asJsonObject as asObj, nonNegativeNumber as nonNegNum, nonEmptyString as nonEmpty } from '../stream-json-session.ts';
import { AGY_TOOL_INPUT_MAX_BYTES, AGY_TOOL_OUTPUT_MAX_BYTES, AGY_TOOL_INPUT_SUMMARY_MAX_CHARS, AGY_TOOL_OUTPUT_SUMMARY_MAX_CHARS, AGY_NON_CMD_TOOLS, AGY_USER_POST_RE } from './base.ts';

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


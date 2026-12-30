// Structured CLI JSON/NDJSON output parsing, token/context/cost accounting,
// and diagnostic error text extraction shared by setup runtime drivers.

import { readTurnUsage, type TurnTelemetry, type TurnUsage } from '../../protocol.ts';

export function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function extractNonEmptyString(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const val = obj[k];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

export function extractContentBlockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    const rec = asRecord(block);
    if (!rec) continue;
    const type = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
    if (type && type !== 'text' && type !== 'output_text' && type !== 'message') continue;
    if (typeof rec.text === 'string') parts.push(rec.text);
  }
  return parts.join('');
}

export function parseJsonObjectsFromStdout(stdout: string): Record<string, unknown>[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{')) {
    try {
      const single = JSON.parse(trimmed) as unknown;
      const rec = asRecord(single);
      if (rec) return [rec];
    } catch { /* fall through to NDJSON line parsing */ }
  }
  const objs: Record<string, unknown>[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      const rec = asRecord(parsed);
      if (rec) objs.push(rec);
    } catch { /* ignore non-JSON log lines */ }
  }
  return objs;
}

export function positiveTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function explicitContext(u: Record<string, unknown> | null | undefined): number | undefined {
  return positiveTokens(u?.context_tokens) ?? positiveTokens(u?.contextTokens);
}

export function cliUsage(u: Record<string, unknown> | null, costUsd?: unknown) {
  const details = asRecord(u?.prompt_tokens_details ?? u?.input_tokens_details);
  const cached = u?.cached_input_tokens ?? u?.cachedInputTokens ?? details?.cached_tokens;
  return readTurnUsage({
    inputTokens: u?.input_tokens ?? u?.inputTokens ?? u?.prompt_tokens ?? u?.prompt_token_count,
    outputTokens: u?.output_tokens ?? u?.outputTokens ?? u?.completion_tokens ?? u?.candidates_token_count,
    cacheReadTokens: cached ?? u?.cache_read_input_tokens ?? u?.cacheReadTokens ?? u?.cache_read_tokens,
    cacheWriteTokens: u?.cache_creation_input_tokens ?? u?.cacheWriteTokens ?? u?.cache_write_tokens,
    inputTokensIncludesCache: cached !== undefined,
    costUsd: costUsd ?? u?.total_cost_usd ?? u?.cost_usd ?? u?.costUsd,
    contextTokens: explicitContext(u),
  });
}

// Only a single model call has a prompt count comparable to the current window.
// Claude/AGY cache counters are additive unless the provider reports a subset.
export function stepContext(usage: TurnUsage | undefined): number | undefined {
  if (!usage || usage.contextTokens) return usage?.contextTokens;
  const cached = usage.cacheReadTokens ?? 0;
  const prompt = usage.inputTokensIncludesCache ? Math.max(usage.inputTokens, cached) : usage.inputTokens + cached;
  return positiveTokens(prompt + (usage.cacheWriteTokens ?? 0));
}

export function lastStepContext(objs: Record<string, unknown>[]): number | undefined {
  for (let i = objs.length - 1; i >= 0; i--) {
    const obj = objs[i]!;
    if (obj.parent_tool_use_id) continue;
    const step = obj.type === 'assistant' ? asRecord(obj.message) : asRecord(obj.step_update);
    const u = asRecord(step?.usage);
    if (!u || u.usageKind === 'cumulative_session' || u.usageKind === 'turn_total') continue;
    const context = explicitContext(step) ?? stepContext(cliUsage(u));
    if (context) return context;
  }
}

export function resultMetrics(objs: Record<string, unknown>[]) {
  const last = objs.findLast(o => o.type === 'result' || o.type === 'turn.completed' || o.event === 'result'
    || (o.type === 'turn.failed' && (o.usage || o.stats || o.total_cost_usd !== undefined || o.cost_usd !== undefined)));
  const result = asRecord(last?.result) ?? last;
  const u = asRecord(result?.usage ?? result?.stats);
  const usage = cliUsage(u, result?.total_cost_usd ?? last?.total_cost_usd ?? result?.cost_usd);
  if (usage) {
    const context = usage.contextTokens ?? explicitContext(result) ?? lastStepContext(objs)
      ?? (result?.num_turns === 1 ? stepContext(usage) : undefined);
    if (context) usage.contextTokens = context;
  }
  const models = Object.keys(asRecord(result?.modelUsage) ?? {});
  const model = extractNonEmptyString(result ?? null, ['model']) ??
    (models.length === 1 ? models[0] : extractNonEmptyString(objs.findLast(o => typeof o.model === 'string') ?? null, ['model']));
  return { usage, model };
}

// A killed CLI may never flush its terminal usage. Count complete step
// records only, replacing repeated updates of the same assistant message.
export function interruptedStepUsage(stdout: string): TurnUsage | undefined {
  const objs = parseJsonObjectsFromStdout(stdout);
  const counters = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd'] as const;
  const steps = new Map<string | number, TurnUsage>();
  for (const obj of objs) {
    const step = obj.type === 'assistant' ? asRecord(obj.message) : asRecord(obj.step_update);
    if (!step || step.model === '<synthetic>') continue;
    const u = asRecord(step.usage);
    if (!u || u.usageKind === 'cumulative_session' || u.usageKind === 'turn_total') continue;
    const usage = cliUsage(u, step.cost_usd);
    if (!usage) continue;
    const id = step.id ?? step.step_index;
    const key = id == null ? steps.size : JSON.stringify([obj.parent_tool_use_id, id]);
    const prev = steps.get(key);
    if (prev) {
      for (const k of counters) {
        if (prev[k] !== undefined) usage[k] = Math.max(prev[k], usage[k] ?? 0);
      }
    }
    steps.set(key, usage);
  }
  if (!steps.size) return;
  const total: TurnUsage = { inputTokens: 0, outputTokens: 0, contextTokens: lastStepContext(objs) };
  for (const usage of steps.values()) {
    for (const k of counters) {
      if (usage[k] !== undefined) total[k] = (total[k] ?? 0) + usage[k];
    }
    if (usage.inputTokensIncludesCache) total.inputTokensIncludesCache = true;
  }
  return readTurnUsage(total);
}

// Some CLIs fail before JSON mode starts. Accept only standalone diagnostics
// here, never arbitrary stdout (including truncated JSONL and tool transcripts).
export function plainCliDiagnostic(stdout: string): string | undefined {
  const line = stdout.trim();
  if (/[\r\n]/.test(line)) return;
  if (/^(?:(?:fatal )?error:|not logged in\b|(?:login|sign in) required\b|please sign in\b|authentication failed\b|unauthorized\b|(?:invalid|missing) api key\b|401 Unauthorized\b|auth_required\b)/i.test(line)) {
    return line;
  }
}

export function cliErrorMessage(obj: Record<string, unknown>): string | undefined {
  return extractNonEmptyString(asRecord(obj.error), ['message', 'detail'])
    ?? extractNonEmptyString(obj, ['error', 'message']);
}

export function extractLineStepTelemetry(obj: Record<string, unknown>): TurnTelemetry | undefined {
  if (obj.parent_tool_use_id) return undefined;
  const step =
    obj.type === 'assistant'
      ? asRecord(obj.message)
      : obj.event === 'step_update'
        ? asRecord(obj.step_update)
        : obj.type === 'turn.completed' || obj.type === 'result' || obj.event === 'result'
          ? (asRecord(obj.result) ?? obj)
          : obj;
  const rawUsage = asRecord(step?.usage ?? step?.stats ?? obj.usage);
  if (!rawUsage || rawUsage.usageKind === 'cumulative_session' || rawUsage.usageKind === 'turn_total') return undefined;
  const usage = cliUsage(rawUsage);
  if (!usage) return undefined;
  const ctx = explicitContext(step) ?? explicitContext(obj) ?? stepContext(usage);
  if (!ctx) return undefined;
  const contextWindowTokens =
    positiveTokens(step?.contextWindowTokens) ??
    positiveTokens(step?.context_window_tokens) ??
    positiveTokens(rawUsage.contextWindowTokens) ??
    positiveTokens(rawUsage.context_window_tokens) ??
    positiveTokens(obj.contextWindowTokens) ??
    positiveTokens(obj.context_window_tokens);
  return {
    usage: { ...usage, contextTokens: ctx },
    ...(contextWindowTokens ? { contextWindowTokens } : {}),
  };
}

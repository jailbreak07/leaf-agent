// The normalized fields feed the existing trace reader. The actual upstream
// JSON stays separate so signatures, images and vendor options survive intact.
import type { ModelMessage, PiApiName } from './pi-core/provider.ts';
import type { PiStreamResultMessage } from './pi-core/provider-adapter.ts';
import type { TurnTrace } from './turn-trace.ts';

type Json = Record<string, unknown>;
function record(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content.map(part => {
    const block = record(part);
    // Keep the normalized transcript readable. The payload and exact wire
    // body retain the native block, including its original bytes.
    if (block.type === 'image' || block.type === 'image_url' || block.type === 'input_image' ||
        String(record(block.inlineData).mimeType).startsWith('image/')) return '[image]';
    return typeof block.text === 'string' ? block.text : JSON.stringify(part);
  }).join('\n');
}

export function traceProviderRequest(trace: TurnTrace, model: string, body: Json) {
  const history = body.messages ?? body.input ?? body.contents;
  const entries = Array.isArray(history) ? history : typeof history === 'string' ? [history] : [];
  const messages: ModelMessage[] = [];
  const system = contentText(body.system ?? body.instructions ?? record(body.systemInstruction).parts);
  const instructions = system ? [system] : [];
  for (const entry of entries) {
    const { role, content, parts, type } = record(entry);
    const text = contentText(content ?? parts ?? entry);
    if (role === 'system' || role === 'developer') instructions.push(text);
    else messages.push({
      role: role === 'model' || role === 'assistant' || type === 'function_call' ? 'assistant'
        : role === 'tool' || type === 'function_call_output' ? 'tool' : 'user',
      content: text,
    });
  }
  return trace.api({
    model, system: instructions.join('\n'), messages, tools: [], stream: body.stream !== false,
  }, false, body);
}

function count(n: unknown) {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function normalizeUsage(api: PiApiName, raw: Json): PiStreamResultMessage['usage'] {
  // OpenRouter can report exact USD totals, including zero, in multiple dialects.
  const cost = typeof raw.cost === 'number' ? { total: raw.cost, totalFromProvider: true } : undefined;
  if (api === 'anthropic-messages') {
    return {
      input: count(raw.input_tokens), output: count(raw.output_tokens),
      cacheRead: count(raw.cache_read_input_tokens), cacheWrite: count(raw.cache_creation_input_tokens), cost,
    };
  }
  if (api === 'google-generative-ai') {
    const cacheRead = count(raw.cachedContentTokenCount);
    return {
      input: Math.max(0, count(raw.promptTokenCount) - cacheRead), cacheRead,
      output: count(raw.candidatesTokenCount) + count(raw.thoughtsTokenCount), cost,
    };
  }
  const details = record(raw.prompt_tokens_details ?? raw.input_tokens_details);
  const cacheRead = count(details.cached_tokens ?? raw.prompt_cache_hit_tokens);
  const cacheWrite = count(details.cache_write_tokens);
  return {
    input: Math.max(0, count(raw.prompt_tokens ?? raw.input_tokens) - cacheRead - cacheWrite),
    output: count(raw.completion_tokens ?? raw.output_tokens), cacheRead, cacheWrite, cost,
  };
}

function frameData(frame: string) {
  return frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
}

// Only inspect protocol fields. A model quoting an error in text or tool
// arguments must never cause a replay. Hold metadata until output starts.
export function inspectProviderFrame(frame: string) {
  const name = /^event:[ \t]*([^\r\n]+)/m.exec(frame)?.[1]?.trim();
  const data = /^\s*[\[{]/.test(frame) ? frame : frameData(frame);
  let event: Json = {};
  if (data && data !== '[DONE]') {
    try { event = record(JSON.parse(data)); } catch { /* non-JSON stream data */ }
  }
  const response = record(event.response);
  const error = event.error ?? response.error;
  const type = event.type ?? name;
  if (error || name === 'error' || type === 'error' || type === 'response.failed' ||
      type === 'overloaded_error' || type === 'fatal_error') {
    const detail = record(error ?? event);
    const code = String(detail.type ?? detail.code ?? type);
    const explicit = Number(detail.status ?? detail.code ?? event.status);
    const status = Number.isInteger(explicit) && explicit >= 400 && explicit < 600 ? explicit
      : code === 'overloaded_error' ? 529
      : code === 'rate_limit_error' || code === 'rate_limit_exceeded' ? 429
      : code === 'authentication_error' || code === 'invalid_api_key' ? 401
      : code === 'permission_error' ? 403
      : code === 'invalid_request_error' ? 400 : 502;
    return { status, body: error ? JSON.stringify({ error }) : data || 'Provider stream failed' };
  }
  if (!data || type === 'ping' || type === 'message_start' || type === 'response.created' ||
      type === 'response.in_progress') return 'pending';
  const block = record(event.content_block);
  if (type === 'content_block_start' && block.type === 'text' && !block.text) return 'pending';
  const choice = Array.isArray(event.choices) ? record(event.choices[0]) : {};
  const delta = record(choice.delta);
  if (choice.delta && !choice.finish_reason && !delta.content &&
      Object.keys(delta).every(key => key === 'role' || key === 'content')) return 'pending';
  return 'content';
}

// Collect usage even if the stream was interrupted before its terminal event.
// The complete upstream response remains available separately in trace options.
export function providerWireResult(api: PiApiName, body: string) {
  const counters: Json = Object.create(null);
  const tools = new Map<string, { callId: string; tool: string; argsText: string }>();
  const responseParts = new Map<string, string>();
  let text = '';
  let stopReason: string | undefined;
  function addTool(index: string, id: unknown, name: unknown, args: unknown, replace = false) {
    const call = tools.get(index) ?? { callId: 'wire-tool-' + index, tool: 'tool', argsText: '' };
    if (typeof id === 'string' && id) call.callId = id;
    if (typeof name === 'string' && name) call.tool = name;
    if (typeof args === 'string') call.argsText = replace ? args : call.argsText + args;
    else if (args && typeof args === 'object' && Object.keys(args).length) call.argsText = JSON.stringify(args);
    tools.set(index, call);
  }
  function visit(event: Json) {
    const response = record(event.response);
    const usage = record(event.usage ?? record(event.message).usage ?? response.usage ?? event.usageMetadata);
    for (const [key, value] of Object.entries(usage)) if (value != null) counters[key] = value;
    const delta = record(event.delta);
    if (api === 'anthropic-messages') {
      const reason = delta.stop_reason ?? event.stop_reason;
      if (typeof reason === 'string' && reason) stopReason = reason;
      if (typeof delta.text === 'string') text += delta.text;
      const index = 'anthropic-' + count(event.index);
      if (typeof delta.partial_json === 'string') addTool(index, null, null, delta.partial_json);
      const blocks = Array.isArray(event.content) ? event.content : [event.content_block];
      for (const [i, value] of blocks.entries()) {
        const block = record(value);
        if (block.type === 'text' && typeof block.text === 'string') text += block.text;
        if (block.type === 'tool_use') addTool(event.content_block ? index : 'anthropic-' + i, block.id, block.name, block.input);
      }
    } else if (api === 'openai-completions') {
      const choice = Array.isArray(event.choices) ? record(event.choices[0]) : {};
      const message = record(choice.delta ?? choice.message);
      if (typeof message.content === 'string') text += message.content;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) stopReason = choice.finish_reason;
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      for (const [i, value] of calls.entries()) {
        const c = record(value), fn = record(c.function);
        addTool('openai-' + (c.index ?? i), c.id, fn.name, fn.arguments);
      }
    } else if (api === 'openai-responses') {
      // Final events repeat earlier deltas. Replace by output/content index,
      // including repeated identical text in distinct message items.
      const outputIndex = count(event.output_index);
      const key = outputIndex + '/' + count(event.content_index);
      if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
        responseParts.set(key, (responseParts.get(key) ?? '') + event.delta);
      }
      if (event.type === 'response.output_text.done' && typeof event.text === 'string') responseParts.set(key, event.text);
      if (event.type === 'response.function_call_arguments.delta') {
        addTool('response-' + outputIndex, null, null, event.delta);
      }
      const status = response.status ?? event.status;
      if (record(response.incomplete_details ?? event.incomplete_details).reason === 'max_output_tokens') stopReason = 'length';
      else if (event.type === 'response.incomplete' || status === 'incomplete') stopReason = 'incomplete';
      else if (status === 'completed' || (event.type === 'response.completed' && !status)) stopReason = 'stop';
      const output = response.output ?? event.output;
      const items = Array.isArray(output) ? output : [event.item];
      for (const [i, value] of items.entries()) {
        const item = record(value);
        const slot = Array.isArray(output) ? i : outputIndex;
        if (item.type === 'function_call') {
          addTool('response-' + slot, item.call_id ?? item.id, item.name, item.arguments, true);
        } else if (item.type === 'message' && Array.isArray(item.content)) {
          for (const [j, block] of item.content.entries()) {
            const part = record(block);
            if (typeof part.text === 'string') responseParts.set(slot + '/' + j, part.text);
          }
        }
      }
    } else {
      for (const candidate of Array.isArray(event.candidates) ? event.candidates : []) {
        const reason = record(candidate).finishReason;
        if (typeof reason === 'string' && reason) stopReason = reason === 'MAX_TOKENS' ? 'length' : reason;
        const { parts } = record(record(candidate).content);
        for (const part of Array.isArray(parts) ? parts : []) {
          const p = record(part);
          if (!p.thought && typeof p.text === 'string') text += p.text;
          if (p.functionCall) {
            const fc = record(p.functionCall);
            addTool('google-' + tools.size, fc.id, fc.name, fc.args);
          }
        }
      }
    }
  }
  function collect(data: string) {
    if (!data || data === '[DONE]') return;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return; }
    for (const entry of Array.isArray(parsed) ? parsed : [parsed]) visit(record(entry));
  }
  if (/^\s*[\[{]/.test(body)) collect(body);
  else {
    for (const frame of body.split(/\r?\n\r?\n/)) {
      collect(frameData(frame));
    }
  }
  const toolCalls = [...tools.values()].map(({ callId, tool, argsText }) => {
    let args: Json = {};
    try { args = record(JSON.parse(argsText)); } catch { /* partial tool input */ }
    return { callId, tool, args };
  });
  return {
    text: api === 'openai-responses' ? [...responseParts.values()].join('') : text,
    toolCalls, stopReason, usage: normalizeUsage(api, counters),
  };
}

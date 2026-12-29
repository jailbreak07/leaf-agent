// Standalone loopback-only Anthropic Messages pi-ai runtime shim for offline
// shadow-replay & CI conformance when @earendil-works/pi-ai is not installed.
// Only permits 127.0.0.1 / localhost / ::1 / [::1] targets.

import { fileURLToPath } from 'node:url';

export const LOOPBACK_PI_AI_SHIM_PATH = fileURLToPath(import.meta.url);

export function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return (
      u.hostname === '127.0.0.1' ||
      u.hostname === 'localhost' ||
      u.hostname === '::1' ||
      u.hostname === '[::1]'
    );
  } catch {
    return false;
  }
}

export function normalizeContext(ctx) {
  return ctx;
}

function toAnthropicMessages(piMessages) {
  const out = [];
  const pushUser = (blocks) => {
    if (blocks.length === 0) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === 'user' && Array.isArray(prev.content)) {
      prev.content.push(...blocks);
    } else {
      out.push({ role: 'user', content: blocks });
    }
  };
  for (const m of piMessages || []) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'user') {
      const blocks = Array.isArray(m.content)
        ? m.content
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => ({ type: 'text', text: b.text }))
        : typeof m.content === 'string' && m.content
          ? [{ type: 'text', text: m.content }]
          : [];
      pushUser(blocks);
    } else if (m.role === 'toolResult') {
      const text = Array.isArray(m.content)
        ? m.content
            .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
            .map((b) => b.text)
            .join('\n')
        : typeof m.content === 'string'
          ? m.content
          : '';
      pushUser([{ type: 'tool_result', tool_use_id: String(m.toolCallId || ''), content: text }]);
    } else if (m.role === 'assistant') {
      const blocks = [];
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string') {
          blocks.push({ type: 'text', text: b.text });
        } else if (b.type === 'toolCall') {
          blocks.push({
            type: 'tool_use',
            id: String(b.id || ''),
            name: String(b.name || ''),
            input: b.arguments && typeof b.arguments === 'object' ? b.arguments : {},
          });
        }
      }
      if (blocks.length > 0) out.push({ role: 'assistant', content: blocks });
    }
  }
  return out;
}

function mergeUsage(usage, frame) {
  if (!frame || typeof frame !== 'object') return;
  if (typeof frame.input_tokens === 'number' && Number.isFinite(frame.input_tokens)) {
    usage.input = Math.max(usage.input, frame.input_tokens);
  }
  if (typeof frame.output_tokens === 'number' && Number.isFinite(frame.output_tokens)) {
    usage.output = Math.max(usage.output, frame.output_tokens);
  }
  if (
    typeof frame.cache_read_input_tokens === 'number' &&
    Number.isFinite(frame.cache_read_input_tokens)
  ) {
    usage.cacheRead = Math.max(usage.cacheRead, frame.cache_read_input_tokens);
  }
  if (
    typeof frame.cache_creation_input_tokens === 'number' &&
    Number.isFinite(frame.cache_creation_input_tokens)
  ) {
    usage.cacheWrite = Math.max(usage.cacheWrite, frame.cache_creation_input_tokens);
  }
}

export function stream(model, ctx, opts = {}) {
  const baseUrl = String(model?.baseUrl || '').replace(/\/+$/, '');
  const endpoint = baseUrl.endsWith('/v1') ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;

  let resolveResult;
  const resultPromise = new Promise((r) => {
    resolveResult = r;
  });

  async function* run() {
    const emptyUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    if (!isLoopbackUrl(endpoint)) {
      resolveResult({
        content: [],
        usage: emptyUsage,
        stopReason: 'error',
        errorMessage: `Loopback pi-ai shim refuses non-loopback endpoint: ${endpoint}`,
      });
      return;
    }

    const body = {
      model: model?.id || 'default',
      max_tokens: opts.maxTokens ?? model?.maxTokens ?? 4096,
      stream: true,
      ...(ctx?.systemPrompt ? { system: ctx.systemPrompt } : {}),
      messages: toAnthropicMessages(ctx?.messages),
      ...(opts.thinkingEnabled && opts.thinkingBudgetTokens
        ? {
            thinking: {
              type: 'enabled',
              budget_tokens: opts.thinkingBudgetTokens,
              ...(opts.thinkingDisplay ? { display: opts.thinkingDisplay } : {}),
            },
          }
        : {}),
    };

    const headers = {
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(opts.apiKey ? { 'x-api-key': String(opts.apiKey) } : {}),
      ...(model?.headers || {}),
      ...(opts.headers || {}),
    };

    let res;
    try {
      res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: opts.signal,
      });
    } catch (err) {
      resolveResult({
        content: [],
        usage: emptyUsage,
        stopReason: opts.signal?.aborted ? 'aborted' : 'error',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    yield { type: 'start' };

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      resolveResult({
        content: [],
        usage: emptyUsage,
        stopReason: 'error',
        errorMessage: `${res.status} ${errText || res.statusText || 'HTTP error'}`,
      });
      return;
    }

    const rawSse = await res.text();
    const blocks = [];
    const usage = { ...emptyUsage };
    let stopReason = 'stop';

    for (const chunk of rawSse.split(/\r?\n\r?\n/)) {
      const dataLines = chunk
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim());
      if (dataLines.length === 0) continue;
      const joined = dataLines.join('\n');
      if (!joined || joined === '[DONE]') continue;
      let ev;
      try {
        ev = JSON.parse(joined);
      } catch {
        continue;
      }
      if (ev.type === 'message_start') {
        mergeUsage(usage, ev.message?.usage);
      } else if (ev.type === 'content_block_start') {
        const idx = Number(ev.index ?? blocks.length);
        const cb = ev.content_block || {};
        if (cb.type === 'thinking') {
          blocks[idx] = { type: 'thinking', thinking: String(cb.thinking || '') };
        } else if (cb.type === 'text') {
          blocks[idx] = { type: 'text', text: String(cb.text || '') };
        } else if (cb.type === 'tool_use') {
          blocks[idx] = {
            type: 'toolCall',
            id: String(cb.id || ''),
            name: String(cb.name || ''),
            arguments: cb.input || {},
          };
        }
      } else if (ev.type === 'content_block_delta') {
        const idx = Number(ev.index ?? 0);
        const d = ev.delta || {};
        if (d.type === 'thinking_delta' && typeof d.thinking === 'string') {
          if (!blocks[idx]) blocks[idx] = { type: 'thinking', thinking: '' };
          blocks[idx].thinking += d.thinking;
          yield { type: 'thinking_delta', delta: d.thinking };
        } else if (d.type === 'text_delta' && typeof d.text === 'string') {
          if (!blocks[idx]) blocks[idx] = { type: 'text', text: '' };
          blocks[idx].text += d.text;
          yield { type: 'text_delta', delta: d.text };
        }
      } else if (ev.type === 'message_delta') {
        mergeUsage(usage, ev.usage);
        const sr = ev.delta?.stop_reason;
        if (sr === 'tool_use') stopReason = 'toolUse';
        else if (sr === 'max_tokens') stopReason = 'length';
        else if (sr) stopReason = 'stop';
      }
    }

    resolveResult({ content: blocks.filter(Boolean), usage, stopReason });
  }

  const iter = run();
  return {
    [Symbol.asyncIterator]() {
      return iter;
    },
    result() {
      return resultPromise;
    },
  };
}

export async function loadApi(api) {
  if (api !== 'anthropic-messages') {
    throw new Error(`Loopback pi-ai shim only supports anthropic-messages, got ${api}`);
  }
  return { stream };
}

export function createLoopbackAnthropicPiAiRuntime() {
  return { normalizeContext, loadApi };
}
